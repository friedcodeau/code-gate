// Coding-agent hook handlers for Claude Code (`PostToolUse`, `PreToolUse`, `Stop`)
// and Cursor (`beforeShellExecution`, `afterFileEdit`).
// Reads JSON context directly from stdin — zero `jq` dependency, cross-platform.

import { execFileSync } from 'child_process';
import { existsSync, readFileSync, realpathSync } from 'fs';
import * as path from 'path';
import { auditLocal, computeChangedLines, Finding } from './checks';
import { applyConfigAndSuppressions, isFileIgnored, loadConfig } from './config';
import { loadPackageContext } from './packageInfo';
import {
  checkPackagesSlopsquat,
  extractAddedDependencies,
  extractNpmInstallPackages,
  SlopsquatOptions,
} from './slopsquat';
import { countFailures, FailLevel } from './report';

export type HookTarget =
  | 'claude-post-edit'
  | 'claude-pre-bash'
  | 'claude-stop'
  | 'cursor-pre-shell'
  | 'cursor-after-edit';

export const VALID_HOOK_TARGETS: HookTarget[] = [
  'claude-post-edit',
  'claude-pre-bash',
  'claude-stop',
  'cursor-pre-shell',
  'cursor-after-edit',
];

export interface HookRunOptions {
  cwd?: string;
  offline?: boolean;
  noSlopsquat?: boolean;
  configPath?: string;
  failOn?: FailLevel;
  slopsquatOptions?: SlopsquatOptions;
}

export interface HookOutcome {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

const AUDITABLE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs',
]);

function gitSafe(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 50 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return undefined;
  }
}

function resolveGitRelPath(repoRoot: string, absPath: string): string | undefined {
  const compute = (root: string, target: string): string | undefined => {
    const rel = path.relative(root, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return undefined;
    }
    return rel.split(path.sep).join('/');
  };
  const direct = compute(repoRoot, absPath);
  if (direct !== undefined) {
    return direct;
  }
  try {
    return compute(realpathSync(repoRoot), realpathSync(absPath));
  } catch {
    return undefined;
  }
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

function formatAgentFeedback(items: Array<{ file: string; findings: Finding[] }>): string {
  const lines: string[] = ['AI Quality Gate blocked this action due to the following issue(s):'];
  for (const item of items) {
    for (const f of item.findings) {
      const rule = f.ruleId ?? f.code;
      const loc = `${item.file}:${f.startLine + 1}:${f.startChar + 1}`;
      lines.push(`- [${rule}] ${loc} — ${f.message}`);
    }
  }
  lines.push('Fix these issues before proceeding.');
  return lines.join('\n');
}

async function auditSingleFileForHook(
  filePath: string,
  opts: HookRunOptions
): Promise<Finding[]> {
  const absPath = path.resolve(opts.cwd ?? process.cwd(), filePath);
  if (!existsSync(absPath)) {
    return [];
  }

  const config = loadConfig(absPath, opts.configPath);
  if (isFileIgnored(absPath, config)) {
    return [];
  }

  const baseName = path.basename(absPath);
  const ext = path.extname(absPath).toLowerCase();
  const isPkgJson = baseName === 'package.json';
  const isCodeFile = AUDITABLE_EXTENSIONS.has(ext);
  if (!isPkgJson && !isCodeFile) {
    return [];
  }

  let content: string;
  try {
    content = readFileSync(absPath, 'utf8');
  } catch {
    return [];
  }

  const dir = path.dirname(absPath);
  const repoRoot = gitSafe(dir, ['rev-parse', '--show-toplevel'])?.trim();
  const gitRel = repoRoot ? resolveGitRelPath(repoRoot, absPath) : undefined;
  const baseline =
    repoRoot && gitRel ? gitSafe(repoRoot, ['show', `HEAD:${gitRel}`]) : undefined;

  if (isPkgJson) {
    if (opts.offline || opts.noSlopsquat || !config.slopsquat.enabled) {
      return [];
    }
    const added = extractAddedDependencies(baseline, content, new Set(config.allowPackages));
    const rawFindings = await checkPackagesSlopsquat(added, {
      minAgeDays: config.slopsquat.minAgeDays,
      minWeeklyDownloads: config.slopsquat.minWeeklyDownloads,
      flagInstallScripts: config.slopsquat.flagInstallScripts,
      offline: opts.offline,
      allowPackages: config.allowPackages,
      ...opts.slopsquatOptions,
    });
    return applyConfigAndSuppressions(rawFindings, content, config);
  }

  const pkgCtx = loadPackageContext(absPath);
  const local = auditLocal(content, {
    knownPackages: pkgCtx?.declaredPackages,
    allowPackages: config.allowPackages,
    pathAliasPrefixes: pkgCtx?.pathAliasPrefixes,
    subpathImports: pkgCtx?.subpathImports,
    filePath: absPath,
    entropyThreshold: config.secrets.entropyThreshold,
    customSecretPatterns: config.secrets.customPatterns,
  });

  const configured = applyConfigAndSuppressions(local.findings, content, config);
  if (baseline === undefined) {
    return configured;
  }
  const changed = computeChangedLines(baseline, content);
  return scopeFindings(configured, changed);
}

function filterByFailLevel(findings: Finding[], failOn: FailLevel): Finding[] {
  const threshold =
    failOn === 'error' ? 1 : failOn === 'warning' ? 2 : failOn === 'info' ? 3 : 0;
  return findings.filter((f) => f.severity <= threshold);
}

/**
 * Pure hook payload handler for Claude Code and Cursor lifecycle events.
 * Does not touch `process.exit`, making every hook behavior unit-testable.
 */
export async function handleHookPayload(
  target: HookTarget,
  payload: unknown,
  opts: HookRunOptions = {}
): Promise<HookOutcome> {
  const obj = (payload && typeof payload === 'object' ? payload : {}) as Record<string, any>;
  const cwd = opts.cwd ?? obj.cwd ?? process.cwd();
  const failOn = opts.failOn ?? 'error';

  switch (target) {
    case 'claude-post-edit': {
      const filePath =
        obj?.tool_input?.file_path ?? obj?.tool_input?.path ?? obj?.file_path;
      if (typeof filePath !== 'string' || !filePath.trim()) {
        return { exitCode: 0 };
      }
      const findings = await auditSingleFileForHook(filePath, { ...opts, cwd });
      const blocking = filterByFailLevel(findings, failOn);
      if (blocking.length > 0) {
        return {
          exitCode: 2,
          stderr: formatAgentFeedback([{ file: filePath, findings: blocking }]),
        };
      }
      return { exitCode: 0 };
    }

    case 'cursor-after-edit': {
      const filePath = obj?.file_path ?? obj?.path ?? obj?.tool_input?.file_path;
      if (typeof filePath !== 'string' || !filePath.trim()) {
        return { exitCode: 0 };
      }
      const findings = await auditSingleFileForHook(filePath, { ...opts, cwd });
      if (findings.length > 0) {
        return {
          exitCode: 0,
          stderr: formatAgentFeedback([{ file: filePath, findings }]),
        };
      }
      return { exitCode: 0 };
    }

    case 'claude-pre-bash':
    case 'cursor-pre-shell': {
      const command = obj?.tool_input?.command ?? obj?.command;
      if (typeof command !== 'string' || !command.trim()) {
        return target === 'cursor-pre-shell'
          ? { exitCode: 0, stdout: JSON.stringify({ permission: 'allow' }) }
          : { exitCode: 0 };
      }

      const packages = extractNpmInstallPackages(command);
      if (packages.length === 0) {
        return target === 'cursor-pre-shell'
          ? { exitCode: 0, stdout: JSON.stringify({ permission: 'allow' }) }
          : { exitCode: 0 };
      }

      const config = loadConfig(cwd, opts.configPath);
      if (opts.offline || opts.noSlopsquat || !config.slopsquat.enabled) {
        return target === 'cursor-pre-shell'
          ? { exitCode: 0, stdout: JSON.stringify({ permission: 'allow' }) }
          : { exitCode: 0 };
      }

      const findings = await checkPackagesSlopsquat(
        packages.map((name) => ({ name })),
        {
          minAgeDays: config.slopsquat.minAgeDays,
          minWeeklyDownloads: config.slopsquat.minWeeklyDownloads,
          flagInstallScripts: config.slopsquat.flagInstallScripts,
          offline: opts.offline,
          allowPackages: config.allowPackages,
          ...opts.slopsquatOptions,
        }
      );

      const configured = applyConfigAndSuppressions(findings, '', config);
      const blocking = filterByFailLevel(configured, failOn);

      if (blocking.length > 0) {
        const message = formatAgentFeedback([{ file: command, findings: blocking }]);
        if (target === 'cursor-pre-shell') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              permission: 'deny',
              userMessage: message,
              agentMessage: message,
            }),
          };
        }
        return { exitCode: 2, stderr: message };
      }

      return target === 'cursor-pre-shell'
        ? { exitCode: 0, stdout: JSON.stringify({ permission: 'allow' }) }
        : { exitCode: 0 };
    }

    case 'claude-stop': {
      // Loop guard: Claude Code sets `stop_hook_active: true` when re-running after a block.
      if (obj?.stop_hook_active === true) {
        return { exitCode: 0 };
      }

      const repoRoot = gitSafe(cwd, ['rev-parse', '--show-toplevel'])?.trim();
      if (!repoRoot) {
        return { exitCode: 0 };
      }

      const diffOut = gitSafe(repoRoot, [
        '-c',
        'core.quotepath=false',
        'diff',
        '--name-only',
        '--diff-filter=ACMR',
        'HEAD',
      ]);
      const files = (diffOut ?? '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);

      const results: Array<{ file: string; findings: Finding[] }> = [];
      for (const rel of files) {
        const abs = path.resolve(repoRoot, rel);
        const findings = await auditSingleFileForHook(abs, { ...opts, cwd: repoRoot });
        const blocking = filterByFailLevel(findings, failOn);
        if (blocking.length > 0) {
          results.push({ file: rel, findings: blocking });
        }
      }

      if (countFailures(results, failOn) > 0) {
        return { exitCode: 2, stderr: formatAgentFeedback(results) };
      }
      return { exitCode: 0 };
    }
  }
}

export function readStdinText(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

export async function runHookCli(argv: string[]): Promise<number> {
  let target: HookTarget | undefined;
  const opts: HookRunOptions = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--offline') {
      opts.offline = true;
    } else if (arg === '--no-slopsquat') {
      opts.noSlopsquat = true;
    } else if (arg === '--config') {
      const val = argv[++i];
      if (!val) {
        console.error('Missing value for --config');
        return 2;
      }
      opts.configPath = val;
    } else if (arg === '--fail-on') {
      const val = argv[++i] as FailLevel | undefined;
      if (!val || !['error', 'warning', 'info', 'never'].includes(val)) {
        console.error(`Invalid --fail-on value: ${val ?? ''}`);
        return 2;
      }
      opts.failOn = val;
    } else if (!arg.startsWith('-') && !target) {
      if (!VALID_HOOK_TARGETS.includes(arg as HookTarget)) {
        console.error(
          `Unknown hook target "${arg}". Expected one of: ${VALID_HOOK_TARGETS.join(', ')}`
        );
        return 2;
      }
      target = arg as HookTarget;
    } else {
      console.error(`Unknown hook option: ${arg}`);
      return 2;
    }
  }

  if (!target) {
    console.error(`Usage: code-gate hook <${VALID_HOOK_TARGETS.join('|')}> [--offline] [--no-slopsquat]`);
    return 2;
  }

  const raw = await readStdinText();
  let payload: unknown = {};
  if (raw.trim()) {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = {};
    }
  }

  const outcome = await handleHookPayload(target, payload, opts);
  if (outcome.stdout) {
    process.stdout.write(outcome.stdout + '\n');
  }
  if (outcome.stderr) {
    process.stderr.write(outcome.stderr + '\n');
  }
  return outcome.exitCode;
}
