// Workspace and git-diff auditing for unopened files in the VS Code extension.
// Reuses the exact same local AST/secret/slopsquat and LLM engines as the LSP server and CLI.

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { auditLocal, computeChangedLines, Finding } from './checks';
import { applyConfigAndSuppressions, isFileIgnored, loadConfig } from './config';
import { callLlmDetailed, LlmConfig, LlmErrorCode, LlmLogger, ManagedQuotaSnapshot } from './llm';
import { loadPackageContext } from './packageInfo';
import { auditPackageJsonSlopsquat } from './slopsquat';

export const AUDITABLE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mts',
  '.cts',
  '.mjs',
  '.cjs',
]);

const SKIPPED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-npm',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.wrangler',
]);

const MAX_FILE_BYTES = 1024 * 1024; // 1 MB safety cap for workspace scans
const GIT_TIMEOUT_MS = 5000;
const AUDIT_CONCURRENCY = 5;

export function isAuditableFile(filePath: string): boolean {
  const base = path.basename(filePath);
  if (base === 'package.json') {
    return true;
  }
  return AUDITABLE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function pathToUri(absPath: string): string {
  return pathToFileURL(path.resolve(absPath)).toString();
}

function execGit(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: 20 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve(undefined);
          return;
        }
        resolve(stdout);
      }
    );
  });
}

function scopeFindings(findings: Finding[], changed: Set<number> | undefined): Finding[] {
  if (changed === undefined) {
    return findings;
  }
  if (changed.size === 0) {
    return [];
  }
  return findings.filter((f) => {
    for (let line = f.startLine; line <= f.endLine; line++) {
      if (changed.has(line)) {
        return true;
      }
    }
    return false;
  });
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function loop(): Promise<void> {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await worker(items[idx]);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => loop());
  await Promise.all(workers);
  return out;
}

export interface FileAuditEntry {
  uri: string;
  filePath: string;
  findings: Finding[];
}

export interface WorkspaceAuditResult {
  filesScanned: number;
  filesWithFindings: number;
  totalFindings: number;
  entries: FileAuditEntry[];
  quota?: ManagedQuotaSnapshot;
  llmError?: string;
  llmErrorCode?: LlmErrorCode;
  upgradeUrl?: string;
  billingPortalUrl?: string;
}

export interface WorkspaceAuditOptions {
  /** Optional open-document text overrides keyed by `file://` URI so unsaved buffers are respected. */
  openDocumentTexts?: Map<string, string>;
  /** Include LLM semantic review (diff-scoped for git diff audits). */
  includeLlm?: boolean;
  /** LLM configuration used when `includeLlm` is true. */
  llmConfig?: LlmConfig;
  /** Skip network slopsquat lookups. */
  offline?: boolean;
  logger?: LlmLogger & { warn?(msg: string): void };
}

/**
 * Discover modified, staged, and untracked auditable files in a git repo relative to `HEAD`.
 */
export async function listGitChangedFiles(rootDir: string): Promise<{
  repoRoot: string | undefined;
  files: Array<{ absPath: string; gitRelPath: string }>;
}> {
  const repoRootRaw = await execGit(rootDir, ['rev-parse', '--show-toplevel']);
  const repoRoot = repoRootRaw?.trim();
  if (!repoRoot) {
    return { repoRoot: undefined, files: [] };
  }

  // `git status --porcelain -uall` covers staged, unstaged, and untracked files cleanly.
  const statusOut = await execGit(repoRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall']);
  const seen = new Set<string>();
  const files: Array<{ absPath: string; gitRelPath: string }> = [];

  for (const rawLine of (statusOut ?? '').split(/\r?\n/)) {
    if (rawLine.length < 4) {
      continue;
    }
    const xy = rawLine.slice(0, 2);
    // Skip deleted files.
    if (xy.includes('D')) {
      continue;
    }
    let rel = rawLine.slice(3).trim();
    // Handle renames (`old -> new`).
    const renameArrow = rel.lastIndexOf(' -> ');
    if (renameArrow !== -1) {
      rel = rel.slice(renameArrow + 4).trim();
    }
    if (rel.startsWith('"') && rel.endsWith('"')) {
      rel = rel.slice(1, -1);
    }
    const absPath = path.resolve(repoRoot, rel);
    const gitRelPath = rel.split(path.sep).join('/');
    if (!seen.has(absPath) && isAuditableFile(absPath) && fs.existsSync(absPath)) {
      seen.add(absPath);
      files.push({ absPath, gitRelPath });
    }
  }

  return { repoRoot, files };
}

/**
 * Walk `rootDir` recursively collecting auditable source files and `package.json`,
 * skipping build/vendor directories and respecting `.codegate.json` ignore globs.
 */
export function walkAuditableFiles(rootDir: string, maxFiles = 1500): string[] {
  const results: string[] = [];
  const rootConfig = loadConfig(rootDir);

  function walk(dir: string): void {
    if (results.length >= maxFiles) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) {
        return;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) {
          continue;
        }
        if (isFileIgnored(fullPath, rootConfig)) {
          continue;
        }
        walk(fullPath);
      } else if (entry.isFile() && isAuditableFile(fullPath)) {
        if (!isFileIgnored(fullPath, rootConfig)) {
          results.push(fullPath);
        }
      }
    }
  }

  walk(path.resolve(rootDir));
  return results;
}

function readTargetText(absPath: string, openDocumentTexts?: Map<string, string>): string | undefined {
  const uri = pathToUri(absPath);
  if (openDocumentTexts?.has(uri)) {
    return openDocumentTexts.get(uri);
  }
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
      return undefined;
    }
    return fs.readFileSync(absPath, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Audit all git-changed (modified, staged, untracked) files under `rootDir`.
 * Findings on existing files are scoped to lines changed vs `HEAD`; untracked
 * files are audited in full.
 */
export async function auditWorkspaceGitDiff(
  rootDir: string,
  opts: WorkspaceAuditOptions = {}
): Promise<WorkspaceAuditResult> {
  const { repoRoot, files } = await listGitChangedFiles(rootDir);
  if (!repoRoot || files.length === 0) {
    return { filesScanned: 0, filesWithFindings: 0, totalFindings: 0, entries: [] };
  }

  let latestQuota: ManagedQuotaSnapshot | undefined;
  let llmError: string | undefined;
  let llmErrorCode: LlmErrorCode | undefined;
  let upgradeUrl: string | undefined;
  let billingPortalUrl: string | undefined;
  let llmHalted = false;

  const entries = await mapWithConcurrency(files, AUDIT_CONCURRENCY, async ({ absPath, gitRelPath }) => {
    const uri = pathToUri(absPath);
    const config = loadConfig(absPath);
    if (isFileIgnored(absPath, config)) {
      return { uri, filePath: absPath, findings: [] as Finding[] };
    }

    const content = readTargetText(absPath, opts.openDocumentTexts);
    if (content === undefined) {
      return { uri, filePath: absPath, findings: [] as Finding[] };
    }

    const baseline = await execGit(repoRoot, ['show', `HEAD:${gitRelPath}`]);

    if (path.basename(absPath) === 'package.json') {
      if (opts.offline || !config.slopsquat.enabled) {
        return { uri, filePath: absPath, findings: [] as Finding[] };
      }
      const raw = await auditPackageJsonSlopsquat(baseline, content, {
        minAgeDays: config.slopsquat.minAgeDays,
        minWeeklyDownloads: config.slopsquat.minWeeklyDownloads,
        flagInstallScripts: config.slopsquat.flagInstallScripts,
        allowPackages: config.allowPackages,
        logger: opts.logger?.warn ? { warn: opts.logger.warn } : undefined,
      });
      return { uri, filePath: absPath, findings: applyConfigAndSuppressions(raw, content, config) };
    }

    const pkgCtx = loadPackageContext(absPath);
    const localAudit = auditLocal(content, {
      knownPackages: pkgCtx?.declaredPackages,
      allowPackages: config.allowPackages,
      pathAliasPrefixes: pkgCtx?.pathAliasPrefixes,
      subpathImports: pkgCtx?.subpathImports,
      filePath: absPath,
      entropyThreshold: config.secrets.entropyThreshold,
      customSecretPatterns: config.secrets.customPatterns,
    });

    const changedLines = baseline !== undefined ? computeChangedLines(baseline, content) : undefined;
    let findings = scopeFindings(
      applyConfigAndSuppressions(localAudit.findings, content, config),
      changedLines
    );

    const hasChangedLines = changedLines === undefined || changedLines.size > 0;
    if (
      opts.includeLlm &&
      !llmHalted &&
      opts.llmConfig &&
      opts.llmConfig.provider !== 'none' &&
      opts.llmConfig.apiKey &&
      localAudit.parseable &&
      hasChangedLines
    ) {
      const llmResult = await callLlmDetailed(
        content,
        uri,
        { ...opts.llmConfig, changedLines },
        content.split('\n').length,
        opts.logger
      );
      if (llmResult.ok) {
        if (llmResult.quota) {
          latestQuota = llmResult.quota;
        }
        const llmAsFindings: Finding[] = llmResult.findings.map((f) => ({
          severity: f.severity,
          startLine: f.startLine,
          startChar: 0,
          endLine: f.endLine,
          endChar: Number.MAX_SAFE_INTEGER,
          message: f.message,
          code: 'llm',
          ruleId: 'llm/semantic',
        }));
        findings = findings.concat(
          scopeFindings(applyConfigAndSuppressions(llmAsFindings, content, config), changedLines)
        );
      } else {
        if (llmResult.quota) {
          latestQuota = llmResult.quota;
        }
        llmError = llmResult.error;
        llmErrorCode = llmResult.errorCode;
        upgradeUrl = llmResult.upgradeUrl;
        billingPortalUrl = llmResult.billingPortalUrl;
        if (
          llmResult.errorCode === 'quota_exceeded' ||
          llmResult.errorCode === 'payg_cap_reached' ||
          llmResult.errorCode === 'auth_required' ||
          llmResult.errorCode === 'subscription_required'
        ) {
          llmHalted = true;
        }
      }
    }

    return { uri, filePath: absPath, findings };
  });

  const nonEmpty = entries.filter((e) => e.findings.length > 0);
  const totalFindings = nonEmpty.reduce((acc, e) => acc + e.findings.length, 0);
  return {
    filesScanned: entries.length,
    filesWithFindings: nonEmpty.length,
    totalFindings,
    entries,
    quota: latestQuota,
    llmError,
    llmErrorCode,
    upgradeUrl,
    billingPortalUrl,
  };
}

/**
 * Audit all auditable files across `rootDir` using deterministic local AST/secret checks
 * (and slopsquatting on modified `package.json` files when inside a git repo).
 */
export async function auditWorkspaceAllFiles(
  rootDir: string,
  opts: Omit<WorkspaceAuditOptions, 'includeLlm' | 'llmConfig'> = {}
): Promise<WorkspaceAuditResult> {
  const filePaths = walkAuditableFiles(rootDir);
  if (filePaths.length === 0) {
    return { filesScanned: 0, filesWithFindings: 0, totalFindings: 0, entries: [] };
  }

  const repoRootRaw = await execGit(rootDir, ['rev-parse', '--show-toplevel']);
  const repoRoot = repoRootRaw?.trim();

  const entries = await mapWithConcurrency(filePaths, AUDIT_CONCURRENCY, async (absPath) => {
    const uri = pathToUri(absPath);
    const config = loadConfig(absPath);
    if (isFileIgnored(absPath, config)) {
      return { uri, filePath: absPath, findings: [] as Finding[] };
    }

    const content = readTargetText(absPath, opts.openDocumentTexts);
    if (content === undefined) {
      return { uri, filePath: absPath, findings: [] as Finding[] };
    }

    if (path.basename(absPath) === 'package.json') {
      if (opts.offline || !config.slopsquat.enabled || !repoRoot) {
        return { uri, filePath: absPath, findings: [] as Finding[] };
      }
      const rel = path.relative(repoRoot, absPath).split(path.sep).join('/');
      const baseline = await execGit(repoRoot, ['show', `HEAD:${rel}`]);
      const raw = await auditPackageJsonSlopsquat(baseline, content, {
        minAgeDays: config.slopsquat.minAgeDays,
        minWeeklyDownloads: config.slopsquat.minWeeklyDownloads,
        flagInstallScripts: config.slopsquat.flagInstallScripts,
        allowPackages: config.allowPackages,
        logger: opts.logger?.warn ? { warn: opts.logger.warn } : undefined,
      });
      return { uri, filePath: absPath, findings: applyConfigAndSuppressions(raw, content, config) };
    }

    const pkgCtx = loadPackageContext(absPath);
    const localAudit = auditLocal(content, {
      knownPackages: pkgCtx?.declaredPackages,
      allowPackages: config.allowPackages,
      pathAliasPrefixes: pkgCtx?.pathAliasPrefixes,
      subpathImports: pkgCtx?.subpathImports,
      filePath: absPath,
      entropyThreshold: config.secrets.entropyThreshold,
      customSecretPatterns: config.secrets.customPatterns,
    });
    const findings = applyConfigAndSuppressions(localAudit.findings, content, config);
    return { uri, filePath: absPath, findings };
  });

  const nonEmpty = entries.filter((e) => e.findings.length > 0);
  const totalFindings = nonEmpty.reduce((acc, e) => acc + e.findings.length, 0);
  return {
    filesScanned: entries.length,
    filesWithFindings: nonEmpty.length,
    totalFindings,
    entries,
  };
}
