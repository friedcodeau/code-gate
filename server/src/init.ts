// One-command setup (`code-gate init`) that non-destructively installs
// Claude Code hooks, Cursor hooks, git pre-commit hooks, and `.codegate.json`.

import * as fs from 'fs';
import * as path from 'path';

export interface InitOptions {
  claude?: boolean;
  cursor?: boolean;
  preCommit?: boolean;
  config?: boolean;
  all?: boolean;
  force?: boolean;
  cwd?: string;
  commandPrefix?: string;
}

export interface InitResult {
  updated: string[];
  skipped: string[];
  messages: string[];
}

const DEFAULT_COMMAND_PREFIX = 'npx -y @friedcodeau/code-gate';

const STARTER_CONFIG = {
  extends: 'recommended',
  ignore: ['dist/**', 'build/**', 'coverage/**', '**/*.min.js'],
  rules: {},
  allowPackages: [],
  slopsquat: {
    enabled: true,
    minAgeDays: 30,
    minWeeklyDownloads: 1000,
    flagInstallScripts: true,
  },
};

function readJsonOrEmpty(filePath: string): Record<string, any> {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, any>)
    : {};
}

function writeJsonPretty(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function hasClaudeHookCommand(entries: unknown, marker: string): boolean {
  if (!Array.isArray(entries)) {
    return false;
  }
  for (const group of entries) {
    if (!group || typeof group !== 'object') {
      continue;
    }
    const hooks = (group as Record<string, unknown>).hooks;
    if (!Array.isArray(hooks)) {
      continue;
    }
    for (const h of hooks) {
      if (
        h &&
        typeof h === 'object' &&
        typeof (h as Record<string, unknown>).command === 'string' &&
        ((h as Record<string, unknown>).command as string).includes(marker)
      ) {
        return true;
      }
    }
  }
  return false;
}

function installClaudeHooks(rootDir: string, cmdPrefix: string, result: InitResult): void {
  const settingsPath = path.join(rootDir, '.claude', 'settings.json');
  const settings = readJsonOrEmpty(settingsPath);
  if (!settings.hooks || typeof settings.hooks !== 'object') {
    settings.hooks = {};
  }

  let changed = false;

  const ensureEvent = (
    eventName: string,
    marker: string,
    entry: Record<string, unknown>
  ): void => {
    if (!Array.isArray(settings.hooks[eventName])) {
      settings.hooks[eventName] = [];
    }
    if (!hasClaudeHookCommand(settings.hooks[eventName], marker)) {
      settings.hooks[eventName].push(entry);
      changed = true;
    }
  };

  ensureEvent('PostToolUse', 'hook claude-post-edit', {
    matcher: 'Edit|Write',
    hooks: [{ type: 'command', command: `${cmdPrefix} hook claude-post-edit` }],
  });
  ensureEvent('PreToolUse', 'hook claude-pre-bash', {
    matcher: 'Bash',
    hooks: [{ type: 'command', command: `${cmdPrefix} hook claude-pre-bash` }],
  });
  ensureEvent('Stop', 'hook claude-stop', {
    hooks: [{ type: 'command', command: `${cmdPrefix} hook claude-stop` }],
  });

  if (changed) {
    writeJsonPretty(settingsPath, settings);
    result.updated.push(settingsPath);
    result.messages.push(`Installed Claude Code hooks in ${path.relative(rootDir, settingsPath)}`);
  } else {
    result.skipped.push(settingsPath);
    result.messages.push(
      `Claude Code hooks already configured in ${path.relative(rootDir, settingsPath)}`
    );
  }
}

function hasCursorHookCommand(entries: unknown, marker: string): boolean {
  if (!Array.isArray(entries)) {
    return false;
  }
  return entries.some(
    (e) =>
      e &&
      typeof e === 'object' &&
      typeof (e as Record<string, unknown>).command === 'string' &&
      ((e as Record<string, unknown>).command as string).includes(marker)
  );
}

function installCursorHooks(rootDir: string, cmdPrefix: string, result: InitResult): void {
  const hooksPath = path.join(rootDir, '.cursor', 'hooks.json');
  const doc = readJsonOrEmpty(hooksPath);
  if (typeof doc.version !== 'number') {
    doc.version = 1;
  }
  if (!doc.hooks || typeof doc.hooks !== 'object') {
    doc.hooks = {};
  }

  let changed = false;
  const ensureEvent = (eventName: string, marker: string, command: string): void => {
    if (!Array.isArray(doc.hooks[eventName])) {
      doc.hooks[eventName] = [];
    }
    if (!hasCursorHookCommand(doc.hooks[eventName], marker)) {
      doc.hooks[eventName].push({ command });
      changed = true;
    }
  };

  ensureEvent(
    'beforeShellExecution',
    'hook cursor-pre-shell',
    `${cmdPrefix} hook cursor-pre-shell`
  );
  ensureEvent(
    'afterFileEdit',
    'hook cursor-after-edit',
    `${cmdPrefix} hook cursor-after-edit`
  );

  if (changed) {
    writeJsonPretty(hooksPath, doc);
    result.updated.push(hooksPath);
    result.messages.push(`Installed Cursor hooks in ${path.relative(rootDir, hooksPath)}`);
  } else {
    result.skipped.push(hooksPath);
    result.messages.push(
      `Cursor hooks already configured in ${path.relative(rootDir, hooksPath)}`
    );
  }
}

function resolveGitHooksDir(rootDir: string): string | undefined {
  const dotGit = path.join(rootDir, '.git');
  if (!fs.existsSync(dotGit)) {
    return undefined;
  }
  const stat = fs.statSync(dotGit);
  if (stat.isDirectory()) {
    return path.join(dotGit, 'hooks');
  }
  // Git worktree/submodule `.git` file pointing to `gitdir: ...`
  try {
    const content = fs.readFileSync(dotGit, 'utf8');
    const m = /^gitdir:\s*(.+)$/m.exec(content);
    if (m) {
      return path.resolve(rootDir, m[1].trim(), 'hooks');
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function installPreCommitHook(
  rootDir: string,
  cmdPrefix: string,
  force: boolean,
  result: InitResult
): void {
  const hooksDir = resolveGitHooksDir(rootDir);
  if (!hooksDir) {
    result.messages.push('Skipped git pre-commit hook (no .git directory found).');
    return;
  }

  const hookPath = path.join(hooksDir, 'pre-commit');
  if (fs.existsSync(hookPath) && !force) {
    const existing = fs.readFileSync(hookPath, 'utf8');
    if (existing.includes('code-gate') || existing.includes('ai-quality-gate')) {
      result.skipped.push(hookPath);
      result.messages.push('Git pre-commit hook already invokes code-gate.');
    } else {
      result.skipped.push(hookPath);
      result.messages.push(
        'Existing .git/hooks/pre-commit found — not overwritten (re-run with --force or add code-gate to your hook manager).'
      );
    }
    return;
  }

  fs.mkdirSync(hooksDir, { recursive: true });
  const script = `#!/bin/sh
# AI Quality Gate — pre-commit hook
if ! ${cmdPrefix} --staged --fail-on error; then
  echo ""
  echo "AI Quality Gate found issues in your staged changes. Commit aborted."
  echo "Fix the issues above, or run 'git commit --no-verify' to bypass."
  exit 1
fi
`;
  fs.writeFileSync(hookPath, script, 'utf8');
  fs.chmodSync(hookPath, 0o755);
  result.updated.push(hookPath);
  result.messages.push('Installed executable git pre-commit hook at .git/hooks/pre-commit');
}

function installConfigFile(rootDir: string, force: boolean, result: InitResult): void {
  const configPath = path.join(rootDir, '.codegate.json');
  if (fs.existsSync(configPath) && !force) {
    result.skipped.push(configPath);
    result.messages.push('Skipped .codegate.json (already exists; pass --force to overwrite).');
    return;
  }
  writeJsonPretty(configPath, STARTER_CONFIG);
  result.updated.push(configPath);
  result.messages.push('Created starter .codegate.json');
}

/** Execute `code-gate init` against `opts.cwd` (default `process.cwd()`). */
export function runInit(opts: InitOptions = {}): InitResult {
  const rootDir = path.resolve(opts.cwd ?? process.cwd());
  const cmdPrefix = opts.commandPrefix ?? DEFAULT_COMMAND_PREFIX;
  const result: InitResult = { updated: [], skipped: [], messages: [] };

  const explicitAny = Boolean(
    opts.all || opts.claude || opts.cursor || opts.preCommit || opts.config
  );

  const doClaude = Boolean(
    opts.all || opts.claude || (!explicitAny && fs.existsSync(path.join(rootDir, '.claude')))
  );
  const doCursor = Boolean(
    opts.all || opts.cursor || (!explicitAny && fs.existsSync(path.join(rootDir, '.cursor')))
  );
  const doPreCommit = Boolean(
    opts.all || opts.preCommit || (!explicitAny && fs.existsSync(path.join(rootDir, '.git')))
  );
  const doConfig = Boolean(opts.all || opts.config || !explicitAny);

  if (doConfig) {
    installConfigFile(rootDir, Boolean(opts.force), result);
  }
  if (doClaude) {
    installClaudeHooks(rootDir, cmdPrefix, result);
  }
  if (doCursor) {
    installCursorHooks(rootDir, cmdPrefix, result);
  }
  if (doPreCommit) {
    installPreCommitHook(rootDir, cmdPrefix, Boolean(opts.force), result);
  }

  return result;
}

export const INIT_HELP_TEXT = `Usage: code-gate init [options]

Install AI Quality Gate hooks and starter configuration in the current repository.
When no target flags are provided, auto-detects .claude/, .cursor/, and .git/ and creates .codegate.json.

Options:
  --claude        Install Claude Code hooks into .claude/settings.json
  --cursor        Install Cursor hooks into .cursor/hooks.json
  --pre-commit    Install git pre-commit hook into .git/hooks/pre-commit
  --config        Create starter .codegate.json
  --all           Install all of the above
  --force         Overwrite existing .codegate.json or .git/hooks/pre-commit
  -h, --help      Show this help`;

export function runInitCli(argv: string[]): number {
  const opts: InitOptions = {};
  for (const arg of argv) {
    switch (arg) {
      case '-h':
      case '--help':
        console.log(INIT_HELP_TEXT);
        return 0;
      case '--claude':
        opts.claude = true;
        break;
      case '--cursor':
        opts.cursor = true;
        break;
      case '--pre-commit':
        opts.preCommit = true;
        break;
      case '--config':
        opts.config = true;
        break;
      case '--all':
        opts.all = true;
        break;
      case '--force':
        opts.force = true;
        break;
      default:
        console.error(`Unknown init option: ${arg}\n\n${INIT_HELP_TEXT}`);
        return 2;
    }
  }

  const res = runInit(opts);
  for (const msg of res.messages) {
    console.log(`  ${msg}`);
  }
  return 0;
}
