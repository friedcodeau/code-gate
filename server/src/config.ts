// Project configuration (`.codegate.json`) and inline suppression handling.
// Shared by the LSP server, CLI, and agent hooks so rules and ignores match everywhere.

import { existsSync, readFileSync, statSync } from 'fs';
import * as path from 'path';
import type { Finding } from './checks';

export type RuleLevel = 'off' | 'info' | 'warning' | 'error';

export interface CustomSecretPattern {
  name: string;
  pattern: string;
}

export interface SlopsquatConfig {
  enabled: boolean;
  minAgeDays: number;
  minWeeklyDownloads: number;
  flagInstallScripts: boolean;
}

export interface SecretsConfig {
  entropyThreshold: number;
  customPatterns: CustomSecretPattern[];
}

export interface CodeGateConfig {
  configPath: string | undefined;
  rootDir: string | undefined;
  extends: 'recommended' | 'strict';
  ignore: string[];
  rules: Record<string, RuleLevel>;
  allowPackages: string[];
  slopsquat: SlopsquatConfig;
  secrets: SecretsConfig;
}

export interface RawCodeGateConfig {
  extends?: 'recommended' | 'strict';
  ignore?: string[];
  rules?: Record<string, RuleLevel>;
  allowPackages?: string[];
  slopsquat?: Partial<SlopsquatConfig>;
  secrets?: Partial<SecretsConfig>;
}

const VALID_LEVELS = new Set<RuleLevel>(['off', 'info', 'warning', 'error']);

const RECOMMENDED_RULES: Record<string, RuleLevel> = {
  'secret/pattern': 'error',
  'secret/entropy': 'error',
  'unsafe/eval': 'error',
  'unsafe/cmd-injection': 'error',
  'unsafe/weak-security': 'error',
  'unsafe/empty-catch': 'warning',
  'import/unknown': 'error',
  'slopsquat/npm': 'error',
  'placeholder/stub': 'warning',
  'repetition/loop': 'warning',
  'ai-cheat/ts-ignore': 'warning',
  'ai-cheat/as-any': 'warning',
  'ai-cheat/eslint-disable': 'warning',
  'ai-cheat/skipped-test': 'warning',
  'ai-cheat/focused-test': 'error',
  'ai-cheat/localhost': 'info',
  'llm/semantic': 'warning',
};

const STRICT_RULE_OVERRIDES: Record<string, RuleLevel> = {
  'ai-cheat/ts-ignore': 'error',
  'ai-cheat/eslint-disable': 'error',
  'ai-cheat/skipped-test': 'error',
  'unsafe/empty-catch': 'error',
  'placeholder/stub': 'error',
};

export const DEFAULT_CONFIG: CodeGateConfig = {
  configPath: undefined,
  rootDir: undefined,
  extends: 'recommended',
  ignore: [],
  rules: { ...RECOMMENDED_RULES },
  allowPackages: [],
  slopsquat: {
    enabled: true,
    minAgeDays: 30,
    minWeeklyDownloads: 1000,
    flagInstallScripts: true,
  },
  secrets: {
    entropyThreshold: 3.4,
    customPatterns: [],
  },
};

interface CachedConfig {
  mtimeMs: number;
  config: CodeGateConfig;
}

const configCache = new Map<string, CachedConfig>();

/** Convert a simple glob (`*`, `**`, `?`) into a RegExp matching POSIX paths. */
export function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i++;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i++;
    } else if ('.+^$()|[]{}'.includes(ch)) {
      re += '\\' + ch;
      i++;
    } else {
      re += ch;
      i++;
    }
  }
  re += '$';
  return new RegExp(re);
}

/** Check whether `filePath` matches any `config.ignore` glob pattern. */
export function isFileIgnored(filePath: string, config: CodeGateConfig): boolean {
  if (config.ignore.length === 0) {
    return false;
  }
  const baseDir = config.rootDir ?? process.cwd();
  const rel = path.relative(baseDir, path.resolve(filePath)).split(path.sep).join('/');
  const candidates = [rel, path.basename(filePath)];
  for (const pattern of config.ignore) {
    const re = globToRegExp(pattern);
    if (candidates.some(c => re.test(c))) {
      return true;
    }
  }
  return false;
}

export function normalizeConfig(
  raw: unknown,
  configPath?: string
): CodeGateConfig {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as RawCodeGateConfig;
  const preset: 'recommended' | 'strict' = obj.extends === 'strict' ? 'strict' : 'recommended';

  const rules: Record<string, RuleLevel> = {
    ...RECOMMENDED_RULES,
    ...(preset === 'strict' ? STRICT_RULE_OVERRIDES : {}),
  };
  if (obj.rules && typeof obj.rules === 'object') {
    for (const [k, v] of Object.entries(obj.rules)) {
      if (VALID_LEVELS.has(v as RuleLevel)) {
        rules[k] = v as RuleLevel;
      }
    }
  }

  const ignore = Array.isArray(obj.ignore)
    ? obj.ignore.filter((p): p is string => typeof p === 'string' && p.trim() !== '')
    : [];

  const allowPackages = Array.isArray(obj.allowPackages)
    ? obj.allowPackages.filter((p): p is string => typeof p === 'string' && p.trim() !== '')
    : [];

  const slopsquatRaw = obj.slopsquat && typeof obj.slopsquat === 'object' ? obj.slopsquat : {};
  const minAgeDays = Number(slopsquatRaw.minAgeDays);
  const minWeeklyDownloads = Number(slopsquatRaw.minWeeklyDownloads);

  const secretsRaw = obj.secrets && typeof obj.secrets === 'object' ? obj.secrets : {};
  const entropyThreshold = Number(secretsRaw.entropyThreshold);
  const customPatterns: CustomSecretPattern[] = Array.isArray(secretsRaw.customPatterns)
    ? secretsRaw.customPatterns.filter(
        (p): p is CustomSecretPattern =>
          Boolean(p) &&
          typeof p === 'object' &&
          typeof p.name === 'string' &&
          typeof p.pattern === 'string' &&
          p.name.length > 0 &&
          p.pattern.length > 0
      )
    : [];

  return {
    configPath,
    rootDir: configPath ? path.dirname(configPath) : undefined,
    extends: preset,
    ignore,
    rules,
    allowPackages,
    slopsquat: {
      enabled: typeof slopsquatRaw.enabled === 'boolean' ? slopsquatRaw.enabled : true,
      minAgeDays: Number.isFinite(minAgeDays) && minAgeDays >= 0 ? minAgeDays : 30,
      minWeeklyDownloads:
        Number.isFinite(minWeeklyDownloads) && minWeeklyDownloads >= 0
          ? minWeeklyDownloads
          : 1000,
      flagInstallScripts:
        typeof slopsquatRaw.flagInstallScripts === 'boolean'
          ? slopsquatRaw.flagInstallScripts
          : true,
    },
    secrets: {
      entropyThreshold:
        Number.isFinite(entropyThreshold) && entropyThreshold > 0 ? entropyThreshold : 3.4,
      customPatterns,
    },
  };
}

function findConfigFile(startDir: string): string | undefined {
  let dir = path.resolve(startDir);
  while (true) {
    const candidate = path.join(dir, '.codegate.json');
    if (existsSync(candidate)) {
      return candidate;
    }
    if (existsSync(path.join(dir, '.git'))) {
      return undefined;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/**
 * Load `.codegate.json` from an explicit path or by walking upward from `fileOrDir`.
 * Falls back to `DEFAULT_CONFIG` if no config file is found or JSON is invalid.
 */
export function loadConfig(fileOrDir: string, explicitConfigPath?: string): CodeGateConfig {
  const targetPath = explicitConfigPath
    ? path.resolve(explicitConfigPath)
    : findConfigFile(
        existsSync(fileOrDir) && statSync(fileOrDir).isDirectory()
          ? fileOrDir
          : path.dirname(path.resolve(fileOrDir))
      );

  if (!targetPath || !existsSync(targetPath)) {
    return DEFAULT_CONFIG;
  }

  try {
    const mtimeMs = statSync(targetPath).mtimeMs;
    const cached = configCache.get(targetPath);
    if (cached && cached.mtimeMs === mtimeMs) {
      return cached.config;
    }
    const parsed = JSON.parse(readFileSync(targetPath, 'utf8'));
    const config = normalizeConfig(parsed, targetPath);
    configCache.set(targetPath, { mtimeMs, config });
    return config;
  } catch {
    return DEFAULT_CONFIG;
  }
}

export interface Suppressions {
  /** Whole-file suppressed rule IDs or category codes. */
  fileRules: Set<string>;
  /** 0-based line index -> suppressed rule IDs or category codes. */
  lineRules: Map<number, Set<string>>;
}

// Inline suppression syntax requires a non-empty `: <reason>` so agents cannot
// silently silence rules without documenting why.
const LINE_SUPPRESS_RE = /\/\/\s*code-gate-ignore\s+([a-z0-9_/*-]+)\s*:\s*(.+)$/i;
const FILE_SUPPRESS_RE = /\/\*\s*code-gate-ignore-file\s+([a-z0-9_/*-]+)\s*:\s*([\s\S]*?)\*\//gi;

/** Parse valid inline and file-level `code-gate-ignore` directives from source text. */
export function parseSuppressions(text: string): Suppressions {
  const fileRules = new Set<string>();
  const lineRules = new Map<number, Set<string>>();

  FILE_SUPPRESS_RE.lastIndex = 0;
  let fm: RegExpExecArray | null;
  while ((fm = FILE_SUPPRESS_RE.exec(text)) !== null) {
    const rule = fm[1].trim().toLowerCase();
    const reason = fm[2].trim();
    if (rule && reason.length > 0) {
      fileRules.add(rule);
    }
  }

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = LINE_SUPPRESS_RE.exec(line);
    if (!m) {
      continue;
    }
    const rule = m[1].trim().toLowerCase();
    const reason = m[2].trim();
    if (!rule || reason.length === 0) {
      continue;
    }
    // If the directive is on its own comment-only line, it applies to the next line;
    // if it's a trailing comment on a code line, it applies to the same line.
    const beforeComment = line.slice(0, m.index).trim();
    const targetLine = beforeComment === '' ? i + 1 : i;
    let set = lineRules.get(targetLine);
    if (!set) {
      set = new Set<string>();
      lineRules.set(targetLine, set);
    }
    set.add(rule);
  }

  return { fileRules, lineRules };
}

function matchesSuppression(set: Set<string> | undefined, finding: Finding): boolean {
  if (!set || set.size === 0) {
    return false;
  }
  const code = finding.code.toLowerCase();
  const ruleId = finding.ruleId?.toLowerCase();
  return (
    set.has('*') ||
    set.has(code) ||
    (ruleId !== undefined && set.has(ruleId))
  );
}

const LEVEL_TO_SEVERITY: Record<Exclude<RuleLevel, 'off'>, number> = {
  error: 1,
  warning: 2,
  info: 3,
};

/**
 * Resolve configured rule level for a finding (specific `ruleId` takes priority
 * over category `code`). Returns `undefined` if no override is configured.
 */
function resolveConfiguredLevel(
  finding: Finding,
  config: CodeGateConfig
): RuleLevel | undefined {
  if (finding.ruleId && finding.ruleId in config.rules) {
    return config.rules[finding.ruleId];
  }
  if (finding.code in config.rules) {
    return config.rules[finding.code];
  }
  return undefined;
}

/**
 * Filter findings by `.codegate.json` rule overrides and valid inline
 * `code-gate-ignore` directives.
 */
export function applyConfigAndSuppressions(
  findings: Finding[],
  text: string,
  config: CodeGateConfig
): Finding[] {
  const suppressions = parseSuppressions(text);
  const out: Finding[] = [];

  for (const f of findings) {
    if (matchesSuppression(suppressions.fileRules, f)) {
      continue;
    }
    if (matchesSuppression(suppressions.lineRules.get(f.startLine), f)) {
      continue;
    }

    const level = resolveConfiguredLevel(f, config);
    if (level === 'off') {
      continue;
    }
    if (level !== undefined) {
      out.push({ ...f, severity: LEVEL_TO_SEVERITY[level] });
    } else {
      out.push(f);
    }
  }

  return out;
}
