// Pure CLI helpers: argument parsing, exit-code logic, and output formatting.
// No filesystem or git access here, so everything is unit-testable.

import { Finding, FindingCode } from './checks';

export type OutputFormat = 'pretty' | 'json' | 'sarif';
export type FailLevel = 'error' | 'warning' | 'info' | 'never';

export interface CliOptions {
  files: string[];
  base: string | undefined;
  all: boolean;
  staged: boolean;
  llm: boolean;
  provider: string | undefined;
  model: string | undefined;
  format: OutputFormat;
  failOn: FailLevel;
  scanSecrets: boolean;
  offline: boolean;
  noSlopsquat: boolean;
  configPath: string | undefined;
  help: boolean;
}

export interface FileResult {
  file: string;
  findings: Finding[];
}

export interface SarifRuleDescriptor {
  id: string;
  name: string;
  shortDescription: { text: string };
  defaultConfiguration: { level: 'error' | 'warning' | 'note' };
}

export const TOOL_VERSION = '0.2.1';

export const SARIF_RULES: SarifRuleDescriptor[] = [
  {
    id: 'ai-quality-gate/secret',
    name: 'HardcodedSecret',
    shortDescription: { text: 'Hardcoded credential or high-entropy secret literal' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'ai-quality-gate/secret/pattern',
    name: 'HardcodedProviderSecret',
    shortDescription: { text: 'Hardcoded provider credential matching a known key format' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'ai-quality-gate/secret/entropy',
    name: 'HighEntropySecret',
    shortDescription: { text: 'High-entropy string literal assigned to a credential-like identifier' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'ai-quality-gate/unsafe',
    name: 'UnsafeCodePattern',
    shortDescription: { text: 'Unsafe dynamic code execution, command injection, weak security, or empty catch block' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'ai-quality-gate/unsafe/eval',
    name: 'UnsafeEval',
    shortDescription: { text: 'Dynamic code execution via eval() or new Function()' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'ai-quality-gate/unsafe/cmd-injection',
    name: 'CommandInjection',
    shortDescription: { text: 'Shell command built with string interpolation or concatenation' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'ai-quality-gate/unsafe/empty-catch',
    name: 'EmptyCatchBlock',
    shortDescription: { text: 'Empty catch block silently swallows errors' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'ai-quality-gate/unsafe/weak-security',
    name: 'WeakSecurityDefault',
    shortDescription: { text: 'Weak security setting (disabled TLS, wildcard CORS, or unsafe HTML injection)' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'ai-quality-gate/import',
    name: 'UndeclaredImport',
    shortDescription: { text: 'Import not declared in package.json or Node builtins (possible hallucinated package)' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'ai-quality-gate/import/unknown',
    name: 'HallucinatedImport',
    shortDescription: { text: 'Import not declared in package.json, tsconfig paths, or Node builtins' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'ai-quality-gate/slopsquat',
    name: 'SlopsquattedDependency',
    shortDescription: { text: 'Newly added npm package exhibits slopsquatting or supply-chain risk signals' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'ai-quality-gate/slopsquat/npm',
    name: 'NpmSlopsquatRisk',
    shortDescription: { text: 'npm package does not exist, is brand-new with low downloads, or runs suspicious install scripts' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'ai-quality-gate/ai-cheat',
    name: 'AiShortcutPattern',
    shortDescription: { text: 'AI shortcut suppressing type/lint checks or skipping tests' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'ai-quality-gate/ai-cheat/ts-ignore',
    name: 'TypeScriptSuppression',
    shortDescription: { text: 'TypeScript suppression (@ts-ignore, @ts-nocheck, or bare @ts-expect-error)' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'ai-quality-gate/ai-cheat/as-any',
    name: 'UnsafeAsAnyCast',
    shortDescription: { text: 'Unsafe cast to any bypassing TypeScript type checking' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'ai-quality-gate/ai-cheat/eslint-disable',
    name: 'BlanketEslintDisable',
    shortDescription: { text: 'Blanket eslint-disable directive without specifying a rule' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'ai-quality-gate/ai-cheat/skipped-test',
    name: 'SkippedTest',
    shortDescription: { text: 'Skipped test (.skip / xit / xdescribe) disabling verification' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'ai-quality-gate/ai-cheat/focused-test',
    name: 'FocusedTest',
    shortDescription: { text: 'Focused test (.only / fit / fdescribe) silently skipping the rest of the test suite' },
    defaultConfiguration: { level: 'error' },
  },
  {
    id: 'ai-quality-gate/ai-cheat/localhost',
    name: 'HardcodedLocalhostUrl',
    shortDescription: { text: 'Hardcoded localhost or 127.0.0.1 URL in non-test source code' },
    defaultConfiguration: { level: 'note' },
  },
  {
    id: 'ai-quality-gate/placeholder',
    name: 'AiPlaceholderStub',
    shortDescription: { text: 'Unimplemented placeholder stub left by an AI generator' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'ai-quality-gate/placeholder/stub',
    name: 'PlaceholderStub',
    shortDescription: { text: 'Unimplemented placeholder throw or comment left by an AI generator' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'ai-quality-gate/repetition',
    name: 'HallucinationLoopRepetition',
    shortDescription: { text: 'Repeated identical lines suggesting an AI generation loop' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'ai-quality-gate/repetition/loop',
    name: 'RepeatedLinesLoop',
    shortDescription: { text: 'Run of identical repeated meaningful lines' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'ai-quality-gate/llm',
    name: 'LlmSemanticFinding',
    shortDescription: { text: 'Semantic bug, hallucinated API, or security issue reported by the LLM layer' },
    defaultConfiguration: { level: 'warning' },
  },
  {
    id: 'ai-quality-gate/llm/semantic',
    name: 'LlmSemanticAnalysis',
    shortDescription: { text: 'Semantic defect detected by the LLM audit pass' },
    defaultConfiguration: { level: 'warning' },
  },
];

const VALID_FORMATS: OutputFormat[] = ['pretty', 'json', 'sarif'];
const VALID_FAIL_LEVELS: FailLevel[] = ['error', 'warning', 'info', 'never'];

const SEVERITY_NAME: Record<number, string> = { 1: 'error', 2: 'warning', 3: 'info' };
const SARIF_LEVEL: Record<number, string> = { 1: 'error', 2: 'warning', 3: 'note' };
// fail-on threshold: a finding counts as a failure when its severity number is
// <= the threshold (1 = error is the most severe).
const FAIL_THRESHOLD: Record<FailLevel, number> = { error: 1, warning: 2, info: 3, never: 0 };

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    files: [],
    base: undefined,
    all: false,
    staged: false,
    llm: false,
    provider: undefined,
    model: undefined,
    format: 'pretty',
    failOn: 'error',
    scanSecrets: true,
    offline: false,
    noSlopsquat: false,
    configPath: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '-h':
      case '--help': opts.help = true; break;
      case '--all': opts.all = true; break;
      case '--staged': opts.staged = true; break;
      case '--llm': opts.llm = true; break;
      case '--no-secrets': opts.scanSecrets = false; break;
      case '--offline': opts.offline = true; break;
      case '--no-slopsquat': opts.noSlopsquat = true; break;
      case '--config': opts.configPath = requireValue(argv, ++i, arg); break;
      case '--base': opts.base = requireValue(argv, ++i, arg); break;
      case '--provider': opts.provider = requireValue(argv, ++i, arg); break;
      case '--model': opts.model = requireValue(argv, ++i, arg); break;
      case '--format': {
        const v = requireValue(argv, ++i, arg);
        if (!VALID_FORMATS.includes(v as OutputFormat)) {
          throw new Error(`Invalid --format "${v}". Expected one of: ${VALID_FORMATS.join(', ')}`);
        }
        opts.format = v as OutputFormat;
        break;
      }
      case '--fail-on': {
        const v = requireValue(argv, ++i, arg);
        if (!VALID_FAIL_LEVELS.includes(v as FailLevel)) {
          throw new Error(`Invalid --fail-on "${v}". Expected one of: ${VALID_FAIL_LEVELS.join(', ')}`);
        }
        opts.failOn = v as FailLevel;
        break;
      }
      default:
        if (arg.startsWith('-')) {
          throw new Error(`Unknown option: ${arg}`);
        }
        opts.files.push(arg);
    }
  }
  return opts;
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (value === undefined) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

/** Count findings that meet or exceed the fail-on threshold. */
export function countFailures(results: FileResult[], failOn: FailLevel): number {
  const threshold = FAIL_THRESHOLD[failOn];
  let count = 0;
  for (const result of results) {
    for (const finding of result.findings) {
      if (finding.severity <= threshold) {
        count++;
      }
    }
  }
  return count;
}

interface Summary {
  files: number;
  errors: number;
  warnings: number;
  info: number;
}

function summarize(results: FileResult[]): Summary {
  const summary: Summary = { files: results.length, errors: 0, warnings: 0, info: 0 };
  for (const result of results) {
    for (const finding of result.findings) {
      if (finding.severity === 1) summary.errors++;
      else if (finding.severity === 2) summary.warnings++;
      else summary.info++;
    }
  }
  return summary;
}

export function formatPretty(results: FileResult[]): string {
  if (results.length === 0) {
    return 'AI Quality Gate: no findings. ✓';
  }
  const lines: string[] = [];
  for (const result of results) {
    for (const finding of result.findings) {
      const sev = (SEVERITY_NAME[finding.severity] ?? 'info').padEnd(7);
      const label = (finding.ruleId ?? finding.code).padEnd(22);
      const loc = `${result.file}:${finding.startLine + 1}:${finding.startChar + 1}`;
      lines.push(`  ${sev} ${label} ${loc}  ${finding.message}`);
    }
  }
  const s = summarize(results);
  lines.push('');
  lines.push(`AI Quality Gate: ${s.errors} error(s), ${s.warnings} warning(s), ${s.info} info across ${s.files} file(s)`);
  return lines.join('\n');
}

export function formatJson(results: FileResult[]): string {
  return JSON.stringify({ summary: summarize(results), results }, null, 2);
}

export function ruleIdForCode(code: FindingCode, ruleId?: string): string {
  return `ai-quality-gate/${ruleId ?? code}`;
}

export function formatSarif(results: FileResult[]): string {
  const sarifResults = results.flatMap(result =>
    result.findings.map(finding => ({
      ruleId: ruleIdForCode(finding.code, finding.ruleId),
      level: SARIF_LEVEL[finding.severity] ?? 'warning',
      message: { text: finding.message },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: result.file },
            region: {
              startLine: finding.startLine + 1,
              startColumn: finding.startChar + 1,
              endLine: finding.endLine + 1,
            },
          },
        },
      ],
    }))
  );

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'AI Quality Gate',
            version: TOOL_VERSION,
            informationUri: 'https://github.com/friedcodeau/code-gate',
            rules: SARIF_RULES,
          },
        },
        results: sarifResults,
      },
    ],
  };
  return JSON.stringify(sarif, null, 2);
}

export const HELP_TEXT = `AI Quality Gate — deterministic guardrail for coding agents, pre-commit, and CI.

Usage:
  code-gate [options] [files...]
  code-gate init [--claude] [--cursor] [--pre-commit] [--config] [--all] [--force]
  code-gate hook <claude-post-edit|claude-pre-bash|claude-stop|cursor-pre-shell|cursor-after-edit>
  code-gate check-pkg <package...> [--format <fmt>] [--fail-on <level>] [--offline]

Target selection (when no files are given):
  (default)            Audit working-tree changes vs HEAD
  --staged             Audit staged changes (for pre-commit hooks)
  --base <ref>         Audit changes between merge-base(<ref>, HEAD) and HEAD (for CI/PR)

Options:
  --all                Audit entire files, not just changed lines
  --config <path>      Path to a .codegate.json config file
  --no-secrets         Skip hardcoded-secret scanning
  --no-slopsquat       Skip npm registry slopsquatting checks on changed package.json
  --offline            Skip all network checks (slopsquatting)
  --llm                Enable the LLM semantic layer
                       (reads CODE_GATE_TOKEN for managed Pro, or AI_QUALITY_GATE_API_KEY + --provider)
  --provider <name>    managed | claude | openai | gemini
  --model <name>       Override the provider's default model
  --format <fmt>       pretty | json | sarif        (default: pretty)
  --fail-on <level>    error | warning | info | never (default: error)
  -h, --help           Show this help

Exit codes:
  0  No findings at or above the --fail-on threshold
  1  Findings met the --fail-on threshold (gate failed)
  2  Usage or runtime error (or agent hook block in 'hook' subcommand)

Environment:
  CODE_GATE_TOKEN            Managed Pro Bearer token (defaults provider to 'managed')
  CODE_GATE_ENDPOINT         Override the managed Pro API URL (default: https://api.codegate.friedcode.au)
  AI_QUALITY_GATE_API_KEY    API key for a BYOK LLM provider
  AI_QUALITY_GATE_PROVIDER   Default provider if --provider is omitted
  AI_QUALITY_GATE_ENDPOINT   Override the provider API URL`;
