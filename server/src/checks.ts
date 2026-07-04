// Pure, dependency-free analysis helpers for the AI Quality Gate language server.
//
// Nothing in this file imports `vscode-languageserver`, so it can be unit-tested
// directly with Node (see checks.test.ts). The server (server.ts) wires these
// results into LSP Diagnostics.

export interface SecretFinding {
  /** Character offset (inclusive) where the match starts. */
  start: number;
  /** Character offset (exclusive) where the match ends. */
  end: number;
  message: string;
}

export interface RepetitionFinding {
  /** 0-based first line of the repeated run. */
  startLine: number;
  /** 0-based last line of the repeated run. */
  endLine: number;
  message: string;
}

interface SecretPattern {
  name: string;
  re: RegExp;
}

// Conservative, well-known credential shapes. Kept specific to avoid flagging
// ordinary identifiers as secrets.
const SECRET_PATTERNS: SecretPattern[] = [
  { name: 'OpenAI key', re: /sk-[a-zA-Z0-9]{20,}/g },
  { name: 'GitHub token', re: /gh[pousr]_[A-Za-z0-9]{36,}/g },
  { name: 'AWS access key id', re: /AKIA[0-9A-Z]{16}/g },
  { name: 'Slack token', re: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  { name: 'Google API key', re: /AIza[0-9A-Za-z_-]{35}/g },
  { name: 'private key block', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g },
];

/** Scan text for hardcoded credentials. */
export function scanSecrets(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const { name, re } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      findings.push({
        start: m.index,
        end: m.index + m[0].length,
        message: `AI Quality Gate: Possible hardcoded secret (${name}). Do not commit AI-generated credentials — move it to an environment variable.`,
      });
      // Guard against a zero-width match causing an infinite loop.
      if (m[0].length === 0) {
        re.lastIndex++;
      }
    }
  }
  return findings;
}

// Catches credential-shaped values that don't match a known provider prefix
// (SECRET_PATTERNS above), e.g. a raw hex/base64 API key from a provider we
// don't special-case. Only fires on assignments to credential-like names, and
// requires high character-entropy, to keep false positives low.
const CREDENTIAL_NAME_RE = /(?:const|let|var|public|private|readonly)?\s*[\w.]*(key|token|secret|password|passwd|credential|apikey|auth)[\w]*\s*[:=]\s*['"]([^'"]{20,})['"]/gi;
const PLACEHOLDER_VALUE_RE = /^(x+|0+|1+|\*+|\.+|-+)$|your|example|changeme|placeholder|dummy|sample|<[^>]+>|\$\{/i;

function shannonEntropy(s: string): number {
  const freq = new Map<string, number>();
  for (const ch of s) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / s.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * Scan for high-entropy string literals assigned to credential-like variable
 * names (key, token, secret, password, ...) that don't match a known provider
 * prefix from `scanSecrets`. Catches hardcoded credentials for providers not
 * on that list.
 */
export function scanEntropySecrets(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  CREDENTIAL_NAME_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CREDENTIAL_NAME_RE.exec(text)) !== null) {
    const value = m[2];
    if (PLACEHOLDER_VALUE_RE.test(value) || shannonEntropy(value) < 3.4) {
      continue;
    }
    const valueStart = m.index + m[0].lastIndexOf(value);
    findings.push({
      start: valueStart,
      end: valueStart + value.length,
      message: `AI Quality Gate: Possible hardcoded secret (high-entropy value assigned to a credential-like name). Do not commit AI-generated credentials — move it to an environment variable.`,
    });
  }
  return findings;
}

/**
 * Blank out comment bodies with spaces (preserving every character offset and
 * line break, so callers can regex-scan the result and still report correct
 * positions into the original text) while leaving string/template literal
 * contents untouched — otherwise a comment like `// http://example.com`
 * would be mistaken for a line comment starting at the `//` inside the URL.
 * Used to keep the code-shape scanners (eval, empty catch, command
 * injection) from matching prose that merely *talks about* those patterns in
 * a comment or docstring, e.g. a doc comment illustrating `eval(...)`.
 */
function stripComments(text: string): string {
  let out = '';
  let inLineComment = false;
  let inBlockComment = false;
  let stringChar: string | null = null;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      out += c === '\n' ? '\n' : ' ';
      if (c === '\n') inLineComment = false;
      i++;
    } else if (inBlockComment) {
      if (c === '*' && next === '/') {
        out += '  ';
        inBlockComment = false;
        i += 2;
      } else {
        out += c === '\n' ? '\n' : ' ';
        i++;
      }
    } else if (stringChar) {
      if (c === '\\' && next !== undefined) {
        out += c + next;
        i += 2;
      } else {
        out += c;
        if (c === stringChar) stringChar = null;
        i++;
      }
    } else if (c === '/' && next === '/') {
      out += '  ';
      inLineComment = true;
      i += 2;
    } else if (c === '/' && next === '*') {
      out += '  ';
      inBlockComment = true;
      i += 2;
    } else if (c === '"' || c === "'" || c === '`') {
      stringChar = c;
      out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Matches `eval(...)` calls — rarely necessary and a common injection vector. */
export function scanEval(rawText: string): SecretFinding[] {
  const text = stripComments(rawText);
  const findings: SecretFinding[] = [];
  const re = /\beval\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    findings.push({
      start: m.index,
      end: m.index + m[0].length,
      message: `AI Quality Gate: Use of eval() is a security risk and rarely necessary — avoid executing dynamic strings as code.`,
    });
  }
  return findings;
}

/**
 * Matches child_process exec/execSync calls whose command string contains
 * template-literal interpolation — a common command-injection shape AI
 * generators introduce when building shell commands from user input.
 */
export function scanCommandInjection(rawText: string): SecretFinding[] {
  const text = stripComments(rawText);
  const findings: SecretFinding[] = [];
  const re = /\b(?:exec|execSync)\s*\(\s*`[^`]*\$\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    findings.push({
      start: m.index,
      end: m.index + m[0].length,
      message: `AI Quality Gate: Shell command built with string interpolation — validate/escape input or use execFile with an argument array to avoid command injection.`,
    });
  }
  return findings;
}

/** Matches empty `catch { }` blocks that silently swallow errors. */
export function scanEmptyCatch(rawText: string): SecretFinding[] {
  const text = stripComments(rawText);
  const findings: SecretFinding[] = [];
  const re = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    findings.push({
      start: m.index,
      end: m.index + m[0].length,
      message: `AI Quality Gate: Empty catch block silently swallows errors — at least log or rethrow.`,
    });
  }
  return findings;
}

// Unambiguous stub markers an AI code generator leaves behind when it didn't
// actually implement something — not a general TODO scanner (too noisy).
const PLACEHOLDER_PATTERNS: RegExp[] = [
  /throw new Error\(\s*['"](?:not implemented|not yet implemented|todo|placeholder)['"]/gi,
  /\/\/\s*(?:your (?:code|logic|implementation) here|todo:?\s*implement|add (?:your )?implementation here|placeholder implementation)/gi,
];

/** Scan for placeholder stubs (unimplemented throws, "your code here" comments) left by an AI generator. */
export function scanPlaceholders(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const re of PLACEHOLDER_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      findings.push({
        start: m.index,
        end: m.index + m[0].length,
        message: `AI Quality Gate: Placeholder left by an AI code generator — implement this before merging.`,
      });
    }
  }
  return findings;
}

export interface ImportRef {
  specifier: string;
  start: number;
  end: number;
}

/** Extract import/require specifiers (static import, dynamic import(), require()) from source text. */
export function scanImportSpecifiers(rawText: string): ImportRef[] {
  const text = stripComments(rawText);
  const refs: ImportRef[] = [];
  const patterns = [
    /\bfrom\s+['"]([^'"]+)['"]/g,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const specifier = m[1];
      const start = m.index + m[0].lastIndexOf(specifier);
      refs.push({ specifier, start, end: start + specifier.length });
    }
  }
  return refs;
}

// Node built-in modules (with and without the `node:` prefix are both handled
// by the caller stripping the prefix before lookup).
export const NODE_BUILTIN_MODULES: Set<string> = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants',
  'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'fs/promises',
  'http', 'http2', 'https', 'inspector', 'module', 'net', 'os', 'path', 'perf_hooks',
  'process', 'punycode', 'querystring', 'readline', 'readline/promises', 'repl', 'stream',
  'stream/promises', 'string_decoder', 'sys', 'timers', 'timers/promises', 'tls',
  'trace_events', 'tty', 'url', 'util', 'util/types', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
]);

function packageNameFromSpecifier(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/**
 * Flag imports that reference a package not declared in `knownPackages` (the
 * project's package.json dependencies) and that isn't a Node builtin. This is
 * a proxy for "hallucinated" imports — a package name an AI generator
 * invented or misremembered. Relative/absolute imports are always skipped.
 */
export function findUnknownImports(text: string, knownPackages: Set<string>): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const ref of scanImportSpecifiers(text)) {
    const spec = ref.specifier;
    if (spec.startsWith('.') || spec.startsWith('/')) {
      continue;
    }
    const bare = spec.startsWith('node:') ? spec.slice(5) : spec;
    if (NODE_BUILTIN_MODULES.has(bare)) {
      continue;
    }
    const pkgName = packageNameFromSpecifier(spec);
    if (knownPackages.has(pkgName)) {
      continue;
    }
    findings.push({
      start: ref.start,
      end: ref.end,
      message: `AI Quality Gate: Import '${spec}' is not a declared dependency in package.json (or a Node builtin) — possible hallucinated import.`,
    });
  }
  return findings;
}

// A line is "trivial" if it's blank or made up only of brackets/punctuation.
// Such lines legitimately repeat in normal code (nested closing braces, `},`
// between array-of-object entries) and must not count as repetition.
function isTrivialLine(trimmed: string): boolean {
  return trimmed === '' || /^[(){}[\]<>;,.]*$/.test(trimmed);
}

/**
 * Detect runs of identical, meaningful lines as a proxy for "hallucination
 * loops" (a model repeating itself). Lines are compared verbatim — including
 * indentation — so the same statement in different scopes doesn't match, and
 * trivial bracket/punctuation lines are skipped. A run of `threshold` or more
 * is reported once, spanning the whole run.
 */
export function scanRepetition(text: string, threshold = 3): RepetitionFinding[] {
  const findings: RepetitionFinding[] = [];
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length) {
    if (isTrivialLine(lines[i].trim())) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) {
      j++;
    }
    const run = j - i;
    if (run >= threshold) {
      findings.push({
        startLine: i,
        endLine: j - 1,
        message: `AI Quality Gate: Potential hallucination loop — identical line repeated ${run} times.`,
      });
    }
    i = j;
  }
  return findings;
}

export type FindingCode = 'secret' | 'repetition' | 'llm' | 'placeholder' | 'unsafe' | 'import';

/**
 * A unified finding shape shared by every consumer (the LSP server and the CLI).
 * Lines and characters are 0-based, matching LSP; the CLI converts to 1-based
 * for human/SARIF output.
 */
export interface Finding {
  severity: number; // 1 = Error, 2 = Warning, 3 = Info
  startLine: number;
  startChar: number;
  endLine: number;
  endChar: number;
  message: string;
  code: FindingCode;
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToPosition(lineStarts: number[], offset: number): { line: number; char: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  let line = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      line = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return { line, char: offset - lineStarts[line] };
}

export interface LocalFindingsOptions {
  /**
   * Declared dependency names (from the project's package.json). When
   * provided, enables the hallucinated-import check; omit to skip it (e.g.
   * when no package.json could be resolved).
   */
  knownPackages?: Set<string>;
}

function pushOffsetFindings(
  findings: Finding[],
  hits: SecretFinding[],
  lineStarts: number[],
  severity: number,
  code: FindingCode
): void {
  for (const h of hits) {
    const start = offsetToPosition(lineStarts, h.start);
    const end = offsetToPosition(lineStarts, h.end);
    findings.push({
      severity,
      startLine: start.line,
      startChar: start.char,
      endLine: end.line,
      endChar: end.char,
      message: h.message,
      code,
    });
  }
}

/**
 * Run all deterministic local checks and return unified findings. This is the
 * single source of truth for the editor extension and the CLI gate, so both
 * surface identical results.
 */
export function collectLocalFindings(text: string, opts: LocalFindingsOptions = {}): Finding[] {
  const lineStarts = computeLineStarts(text);
  const lines = text.split('\n');
  const findings: Finding[] = [];

  pushOffsetFindings(findings, scanSecrets(text), lineStarts, 1, 'secret');
  pushOffsetFindings(findings, scanEntropySecrets(text), lineStarts, 1, 'secret');
  pushOffsetFindings(findings, scanEval(text), lineStarts, 1, 'unsafe');
  pushOffsetFindings(findings, scanCommandInjection(text), lineStarts, 1, 'unsafe');
  pushOffsetFindings(findings, scanEmptyCatch(text), lineStarts, 2, 'unsafe');
  pushOffsetFindings(findings, scanPlaceholders(text), lineStarts, 2, 'placeholder');
  if (opts.knownPackages) {
    pushOffsetFindings(findings, findUnknownImports(text, opts.knownPackages), lineStarts, 1, 'import');
  }

  for (const r of scanRepetition(text)) {
    findings.push({
      severity: 2,
      startLine: r.startLine,
      startChar: 0,
      endLine: r.endLine,
      endChar: (lines[r.endLine] ?? '').length,
      message: r.message,
      code: 'repetition',
    });
  }

  return findings;
}

/**
 * Compute the set of 0-based line indices in `current` that are new relative to
 * `baseline`. Uses a content multiset rather than positional comparison so that
 * inserting a block doesn't mark everything after it as "changed". This is the
 * basis of the `changedLines` audit mode — it lets the gate focus on freshly
 * introduced (e.g. AI-pasted) code instead of the whole file.
 */
export function computeChangedLines(baseline: string, current: string): Set<number> {
  const changed = new Set<number>();
  const baseCounts = new Map<string, number>();
  for (const line of baseline.split('\n')) {
    const key = line.trim();
    baseCounts.set(key, (baseCounts.get(key) ?? 0) + 1);
  }
  const currentLines = current.split('\n');
  for (let i = 0; i < currentLines.length; i++) {
    const key = currentLines[i].trim();
    if (key === '') {
      continue;
    }
    const remaining = baseCounts.get(key) ?? 0;
    if (remaining > 0) {
      baseCounts.set(key, remaining - 1);
    } else {
      changed.add(i);
    }
  }
  return changed;
}

/**
 * Convert a `file://` document URI to a filesystem path. Returns `undefined`
 * for non-file URIs (e.g. untitled/in-memory documents), which have no path to
 * resolve against git.
 */
export function uriToPath(uri: string): string | undefined {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== 'file:') {
      return undefined;
    }
    let p = decodeURIComponent(parsed.pathname);
    // Windows drive paths arrive as "/C:/..." — strip the leading slash.
    if (/^\/[a-zA-Z]:/.test(p)) {
      p = p.slice(1);
    }
    return p;
  } catch {
    return undefined;
  }
}

export interface LlmFinding {
  severity: number;
  startLine: number;
  endLine: number;
  message: string;
}

/**
 * Parse the raw text response from an LLM into validated findings. The LLM is
 * prompted to return a JSON array of `{ severity, line, endLine, message }`
 * objects (1-based lines). This function:
 * - Strips markdown code fences if the model wraps its output
 * - Parses JSON
 * - Validates each entry, dropping malformed ones
 * - Converts 1-based line numbers to 0-based and clamps to `[0, lineCount)`
 */
/**
 * Coerce a parsed LLM response into the findings array. Accepts a bare array,
 * or an object that wraps the array under a common key (or any array-valued
 * property) — some providers and JSON response modes wrap output in an object.
 */
function toFindingArray(parsed: unknown): unknown[] | undefined {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    for (const key of ['findings', 'results', 'issues', 'diagnostics']) {
      if (Array.isArray(obj[key])) {
        return obj[key] as unknown[];
      }
    }
    for (const value of Object.values(obj)) {
      if (Array.isArray(value)) {
        return value;
      }
    }
  }
  return undefined;
}

export function parseLlmFindings(rawText: string, lineCount: number): LlmFinding[] {
  const stripped = rawText
    .replace(/^```(?:json)?\s*\n?/i, '')
    .replace(/\n?```\s*$/, '')
    .trim();

  let arr: unknown[];
  try {
    const parsed = JSON.parse(stripped);
    const extracted = toFindingArray(parsed);
    if (!extracted) {
      return [];
    }
    arr = extracted;
  } catch {
    return [];
  }

  const findings: LlmFinding[] = [];
  const maxLine = Math.max(0, lineCount - 1);
  const clamp = (n: unknown) => Math.max(0, Math.min(maxLine, Math.floor(Number(n) || 1) - 1));

  for (const item of arr) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.message !== 'string' || !entry.message) {
      continue;
    }
    const sev = [1, 2, 3, 4].includes(entry.severity as number) ? (entry.severity as number) : 2;
    const startLine = clamp(entry.line);
    const endLine = entry.endLine != null ? clamp(entry.endLine) : startLine;

    findings.push({
      severity: sev,
      startLine: Math.min(startLine, endLine),
      endLine: Math.max(startLine, endLine),
      message: `[LLM Analysis] ${entry.message}`,
    });
  }
  return findings;
}
