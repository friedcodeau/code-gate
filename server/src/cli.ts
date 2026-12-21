// Headless CLI for coding-agent hooks, pre-commit, and CI gating. Reuses the
// exact same analysis engine as the editor extension so results never drift.

import { execFileSync } from 'child_process';
import { readFileSync, realpathSync } from 'fs';
import * as path from 'path';
import { auditLocal, computeChangedLines, Finding } from './checks';
import { applyConfigAndSuppressions, isFileIgnored, loadConfig } from './config';
import { runHookCli } from './hooks';
import { runInitCli } from './init';
import { callLlm, LlmProvider } from './llm';
import { loadPackageContext } from './packageInfo';
import { auditPackageJsonSlopsquat, checkPackagesSlopsquat } from './slopsquat';
import {
  parseArgs,
  CliOptions,
  FileResult,
  formatPretty,
  formatJson,
  formatSarif,
  countFailures,
  HELP_TEXT,
} from './report';

const AUDITABLE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs',
]);

interface TargetFile {
  displayPath: string;
  absPath: string;
  gitRelPath: string | undefined;
}

function gitSafe(args: string[]): string | undefined {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      maxBuffer: 50 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return undefined;
  }
}

function splitLines(out: string | undefined): string[] {
  return (out ?? '').split('\n').map(l => l.trim()).filter(Boolean);
}

function resolveGitRelPath(repoRoot: string, absPath: string): string | undefined {
  const computeRel = (root: string, target: string): string | undefined => {
    const rel = path.relative(root, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return undefined;
    }
    return rel.split(path.sep).join('/');
  };

  const direct = computeRel(repoRoot, absPath);
  if (direct !== undefined) {
    return direct;
  }

  try {
    return computeRel(realpathSync(repoRoot), realpathSync(absPath));
  } catch {
    return undefined;
  }
}

function isPackageJson(filePath: string): boolean {
  return path.basename(filePath) === 'package.json';
}

function isAuditable(filePath: string): boolean {
  return AUDITABLE_EXTENSIONS.has(path.extname(filePath).toLowerCase()) || isPackageJson(filePath);
}

/** Resolve which files to audit based on the selection flags. */
function resolveTargetFiles(opts: CliOptions, repoRoot: string | undefined): TargetFile[] {
  if (opts.files.length > 0) {
    return opts.files.map(file => {
      const absPath = path.resolve(file);
      return {
        displayPath: file,
        absPath,
        gitRelPath: repoRoot ? resolveGitRelPath(repoRoot, absPath) : undefined,
      };
    });
  }

  if (!repoRoot) {
    return [];
  }

  let relPaths: string[];
  if (opts.staged) {
    relPaths = splitLines(
      gitSafe(['-C', repoRoot, '-c', 'core.quotepath=false', 'diff', '--name-only', '--cached', '--diff-filter=ACMR'])
    );
  } else if (opts.base) {
    relPaths = splitLines(
      gitSafe(['-C', repoRoot, '-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=ACMR', `${opts.base}...HEAD`])
    );
  } else {
    relPaths = splitLines(
      gitSafe(['-C', repoRoot, '-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=ACMR', 'HEAD'])
    );
  }

  return relPaths.map(rel => ({
    displayPath: rel,
    absPath: path.resolve(repoRoot, rel),
    gitRelPath: rel.split(path.sep).join('/'),
  }));
}

/** The content to analyze for a file (index content in --staged mode, else disk). */
function readAuditContent(
  target: TargetFile,
  opts: CliOptions,
  repoRoot: string | undefined
): string | undefined {
  if (opts.staged && repoRoot && target.gitRelPath) {
    return gitSafe(['-C', repoRoot, 'show', `:${target.gitRelPath}`]);
  }
  try {
    return readFileSync(target.absPath, 'utf8');
  } catch {
    return undefined;
  }
}

/** Resolve the git commit ref used for diff scoping (`merge-base` for `--base`, else `HEAD`). */
function resolveBaselineRef(opts: CliOptions, repoRoot: string | undefined): string | undefined {
  if (!repoRoot) {
    return undefined;
  }
  if (opts.staged || !opts.base) {
    return 'HEAD';
  }
  const mergeBase = gitSafe(['-C', repoRoot, 'merge-base', opts.base, 'HEAD'])?.trim();
  return mergeBase || opts.base;
}

/** The baseline content to diff against for line scoping, or undefined for new files. */
function readBaselineContent(
  target: TargetFile,
  repoRoot: string | undefined,
  baselineRef: string | undefined
): string | undefined {
  if (!repoRoot || !target.gitRelPath || !baselineRef) {
    return undefined;
  }
  return gitSafe(['-C', repoRoot, 'show', `${baselineRef}:${target.gitRelPath}`]);
}

function findingIntersectsChanged(finding: Finding, changed: Set<number>): boolean {
  for (let line = finding.startLine; line <= finding.endLine; line++) {
    if (changed.has(line)) {
      return true;
    }
  }
  return false;
}

function scopeFindings(findings: Finding[], changed: Set<number> | undefined): Finding[] {
  if (changed === undefined) {
    return findings;
  }
  if (changed.size === 0) {
    return [];
  }
  return findings.filter(f => findingIntersectsChanged(f, changed));
}

async function runLlmLayer(
  content: string,
  displayPath: string,
  opts: CliOptions,
  lineCount: number,
  changedLines?: Set<number>
): Promise<Finding[]> {
  const provider = (
    opts.provider ??
    process.env.AI_QUALITY_GATE_PROVIDER ??
    (process.env.CODE_GATE_TOKEN ? 'managed' : 'none')
  ) as LlmProvider;
  const apiKey =
    provider === 'managed'
      ? (process.env.CODE_GATE_TOKEN ?? process.env.AI_QUALITY_GATE_API_KEY ?? '')
      : (process.env.AI_QUALITY_GATE_API_KEY ?? '');
  if (provider === 'none' || !apiKey) {
    return [];
  }
  const endpointOverride =
    provider === 'managed'
      ? (process.env.CODE_GATE_ENDPOINT ?? process.env.AI_QUALITY_GATE_ENDPOINT ?? '')
      : (process.env.AI_QUALITY_GATE_ENDPOINT ?? '');
  const llmFindings = await callLlm(
    content,
    displayPath,
    {
      provider,
      apiKey,
      endpointOverride,
      model: opts.model ?? '',
      changedLines,
      thinkingLevel: provider === 'managed' ? 'high' : undefined,
    },
    lineCount,
    { info: () => {}, error: (m: string) => console.error(`[ai-quality-gate] ${m}`) }
  );
  return llmFindings.map(f => ({
    severity: f.severity,
    startLine: f.startLine,
    startChar: 0,
    endLine: f.endLine,
    endChar: Number.MAX_SAFE_INTEGER,
    message: f.message,
    code: 'llm' as const,
    ruleId: 'llm/semantic',
  }));
}

async function auditFile(
  target: TargetFile,
  opts: CliOptions,
  repoRoot: string | undefined,
  baselineRef: string | undefined
): Promise<Finding[]> {
  const config = loadConfig(target.absPath, opts.configPath);
  if (isFileIgnored(target.absPath, config)) {
    return [];
  }

  const content = readAuditContent(target, opts, repoRoot);
  if (content === undefined) {
    return [];
  }

  if (isPackageJson(target.absPath)) {
    if (opts.offline || opts.noSlopsquat || !config.slopsquat.enabled) {
      return [];
    }
    const baseline = opts.all
      ? undefined
      : readBaselineContent(target, repoRoot, baselineRef);
    const slopFindings = await auditPackageJsonSlopsquat(baseline, content, {
      minAgeDays: config.slopsquat.minAgeDays,
      minWeeklyDownloads: config.slopsquat.minWeeklyDownloads,
      flagInstallScripts: config.slopsquat.flagInstallScripts,
      offline: opts.offline,
      allowPackages: config.allowPackages,
      logger: { warn: (m: string) => console.error(m) },
    });
    return applyConfigAndSuppressions(slopFindings, content, config);
  }

  const pkgCtx = loadPackageContext(target.absPath);
  const localAudit = auditLocal(content, {
    knownPackages: pkgCtx?.declaredPackages,
    allowPackages: config.allowPackages,
    pathAliasPrefixes: pkgCtx?.pathAliasPrefixes,
    subpathImports: pkgCtx?.subpathImports,
    filePath: target.absPath,
    entropyThreshold: config.secrets.entropyThreshold,
    customSecretPatterns: config.secrets.customPatterns,
  });

  let findings = applyConfigAndSuppressions(localAudit.findings, content, config);
  if (!opts.scanSecrets) {
    findings = findings.filter(f => f.code !== 'secret');
  }

  let changed: Set<number> | undefined;
  if (!opts.all) {
    const baseline = readBaselineContent(target, repoRoot, baselineRef);
    if (baseline !== undefined) {
      changed = computeChangedLines(baseline, content);
      findings = scopeFindings(findings, changed);
    }
  }

  // Match LSP behavior: only call the LLM when syntax parses and there are changed lines.
  const hasChangedLines = changed === undefined || changed.size > 0;
  if (opts.llm && localAudit.parseable && hasChangedLines) {
    const llm = applyConfigAndSuppressions(
      await runLlmLayer(content, target.displayPath, opts, content.split('\n').length, changed),
      content,
      config
    );
    findings = findings.concat(scopeFindings(llm, changed));
  }

  return findings;
}

const AUDIT_CONCURRENCY = 5;

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function runNext(): Promise<void> {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i]);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => runNext());
  await Promise.all(workers);
  return results;
}

async function runCheckPkg(argv: string[]): Promise<number> {
  let opts: CliOptions;
  try {
    opts = parseArgs(argv);
  } catch (err: any) {
    console.error(err?.message ?? String(err));
    return 2;
  }

  if (opts.help || opts.files.length === 0) {
    console.log(
      'Usage: code-gate check-pkg <package...> [--format pretty|json|sarif] [--fail-on error|warning|info|never] [--offline]'
    );
    return opts.help ? 0 : 2;
  }

  const config = loadConfig(process.cwd(), opts.configPath);
  const findings = await checkPackagesSlopsquat(
    opts.files.map(name => ({ name })),
    {
      minAgeDays: config.slopsquat.minAgeDays,
      minWeeklyDownloads: config.slopsquat.minWeeklyDownloads,
      flagInstallScripts: config.slopsquat.flagInstallScripts,
      offline: opts.offline,
      allowPackages: config.allowPackages,
      logger: { warn: (m: string) => console.error(m) },
    }
  );
  const configured = applyConfigAndSuppressions(findings, '', config);
  const results: FileResult[] =
    configured.length > 0 ? [{ file: 'package.json', findings: configured }] : [];

  const output =
    opts.format === 'json'
      ? formatJson(results)
      : opts.format === 'sarif'
        ? formatSarif(results)
        : formatPretty(results);
  console.log(output);

  return countFailures(results, opts.failOn) > 0 ? 1 : 0;
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const sub = rawArgs[0];

  if (sub === 'init') {
    process.exit(runInitCli(rawArgs.slice(1)));
  }
  if (sub === 'hook') {
    process.exit(await runHookCli(rawArgs.slice(1)));
  }
  if (sub === 'check-pkg') {
    process.exit(await runCheckPkg(rawArgs.slice(1)));
  }

  const auditArgs = sub === 'audit' ? rawArgs.slice(1) : rawArgs;

  let opts: CliOptions;
  try {
    opts = parseArgs(auditArgs);
  } catch (err: any) {
    console.error(err?.message ?? String(err));
    console.error(`\n${HELP_TEXT}`);
    process.exit(2);
  }

  if (opts.help) {
    console.log(HELP_TEXT);
    process.exit(0);
  }

  const repoRoot = gitSafe(['rev-parse', '--show-toplevel'])?.trim();
  const baselineRef = resolveBaselineRef(opts, repoRoot);
  const targets = resolveTargetFiles(opts, repoRoot).filter(t => isAuditable(t.absPath));

  const perFile = await mapWithConcurrency(targets, AUDIT_CONCURRENCY, async target => {
    const findings = await auditFile(target, opts, repoRoot, baselineRef);
    return findings.length > 0 ? { file: target.displayPath, findings } : undefined;
  });
  const results: FileResult[] = perFile.filter((r): r is FileResult => r !== undefined);

  const output =
    opts.format === 'json'
      ? formatJson(results)
      : opts.format === 'sarif'
        ? formatSarif(results)
        : formatPretty(results);
  console.log(output);

  const failures = countFailures(results, opts.failOn);
  process.exit(failures > 0 ? 1 : 0);
}

main().catch(err => {
  console.error(err?.message ?? String(err));
  process.exit(2);
});
