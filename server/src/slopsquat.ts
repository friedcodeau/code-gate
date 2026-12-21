// Real npm slopsquatting defense:
// - Extracts newly added dependencies from `package.json` diffs or shell install commands.
// - Checks npm registry existence, package age, weekly downloads, repository metadata,
//   and install lifecycle scripts (`preinstall` / `install` / `postinstall`).
// - Uses bounded concurrency, a 24-hour local cache, and fails open when offline.

import * as http from 'http';
import * as https from 'https';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Finding } from './checks';

export interface AddedDependency {
  name: string;
  specifier: string;
  section: string;
  line: number;
  startChar: number;
  endChar: number;
}

export interface SlopsquatOptions {
  minAgeDays?: number;
  minWeeklyDownloads?: number;
  flagInstallScripts?: boolean;
  offline?: boolean;
  allowPackages?: string[];
  registryUrl?: string;
  downloadsUrl?: string;
  timeoutMs?: number;
  cachePath?: string | null;
  nowMs?: number;
  logger?: { warn(msg: string): void };
}

export interface PackageMetadata {
  exists: boolean;
  createdAt?: string;
  ageDays?: number;
  weeklyDownloads?: number;
  installScripts: string[];
  hasRepository: boolean;
}

interface CacheEntry {
  fetchedAt: number;
  metadata: PackageMetadata;
}

const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org';
const DEFAULT_DOWNLOADS_URL = 'https://api.npmjs.org';
const DEFAULT_TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const SLOPSQUAT_CONCURRENCY = 5;

const DEP_SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

const NON_REGISTRY_SPECIFIER_PREFIXES = [
  'workspace:',
  'file:',
  'link:',
  'portal:',
  'patch:',
  'git+',
  'git://',
  'github:',
  'http://',
  'https://',
];

function isRegistrySpecifier(specifier: string): boolean {
  const trimmed = specifier.trim();
  if (!trimmed) {
    return false;
  }
  for (const prefix of NON_REGISTRY_SPECIFIER_PREFIXES) {
    if (trimmed.startsWith(prefix)) {
      return false;
    }
  }
  if (trimmed.startsWith('.') || trimmed.startsWith('/')) {
    return false;
  }
  return true;
}

function collectDeclaredMap(jsonText: string | undefined): Map<string, { specifier: string; section: string }> {
  const result = new Map<string, { specifier: string; section: string }>();
  if (!jsonText) {
    return result;
  }
  try {
    const parsed = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== 'object') {
      return result;
    }
    for (const section of DEP_SECTIONS) {
      const obj = (parsed as Record<string, unknown>)[section];
      if (!obj || typeof obj !== 'object') {
        continue;
      }
      for (const [name, spec] of Object.entries(obj as Record<string, unknown>)) {
        if (typeof spec === 'string' && !result.has(name)) {
          result.set(name, { specifier: spec, section });
        }
      }
    }
  } catch {
    // Ignore malformed JSON.
  }
  return result;
}

function locatePackageLine(
  jsonText: string,
  pkgName: string
): { line: number; startChar: number; endChar: number } {
  const lines = jsonText.split(/\r?\n/);
  const needle = `"${pkgName}"`;
  for (let i = 0; i < lines.length; i++) {
    const idx = lines[i].indexOf(needle);
    if (idx !== -1 && lines[i].slice(idx + needle.length).trimStart().startsWith(':')) {
      return { line: i, startChar: idx + 1, endChar: idx + 1 + pkgName.length };
    }
  }
  return { line: 0, startChar: 0, endChar: pkgName.length };
}

/**
 * Extract newly added npm registry dependencies by comparing `currentPkgJson`
 * against `baselinePkgJson` (or all registry dependencies when `baselinePkgJson`
 * is undefined, e.g. a brand-new `package.json`).
 */
export function extractAddedDependencies(
  baselinePkgJson: string | undefined,
  currentPkgJson: string,
  allowPackages?: Set<string>
): AddedDependency[] {
  const baseline = collectDeclaredMap(baselinePkgJson);
  const current = collectDeclaredMap(currentPkgJson);
  const added: AddedDependency[] = [];

  for (const [name, info] of current.entries()) {
    if (baseline.has(name)) {
      continue;
    }
    if (allowPackages?.has(name)) {
      continue;
    }
    if (!isRegistrySpecifier(info.specifier)) {
      continue;
    }
    const pos = locatePackageLine(currentPkgJson, name);
    added.push({
      name,
      specifier: info.specifier,
      section: info.section,
      line: pos.line,
      startChar: pos.startChar,
      endChar: pos.endChar,
    });
  }

  return added;
}

const FLAGS_WITH_VALUE = new Set([
  '--registry',
  '--prefix',
  '--cwd',
  '--filter',
  '-C',
  '-F',
  '--tag',
  '--cache',
  '--userconfig',
  '--workspace',
  '-w',
]);

function normalizeInstallArg(token: string): string | undefined {
  let clean = token.trim().replace(/^['"]|['"]$/g, '');
  if (!clean || clean.startsWith('-')) {
    return undefined;
  }
  for (const prefix of NON_REGISTRY_SPECIFIER_PREFIXES) {
    if (clean.startsWith(prefix)) {
      return undefined;
    }
  }
  if (
    clean.startsWith('.') ||
    clean.startsWith('/') ||
    clean.endsWith('.tgz') ||
    clean.endsWith('.tar.gz')
  ) {
    return undefined;
  }
  // Strip version/tag suffix: `lodash@^4.17.21` -> `lodash`, `@scope/pkg@1.2.3` -> `@scope/pkg`
  if (clean.startsWith('@')) {
    const atIdx = clean.indexOf('@', 1);
    if (atIdx !== -1) {
      clean = clean.slice(0, atIdx);
    }
    if (!/^@[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(clean)) {
      return undefined;
    }
    return clean;
  }
  const atIdx = clean.indexOf('@');
  if (atIdx !== -1) {
    clean = clean.slice(0, atIdx);
  }
  if (!/^[a-z0-9._-]+$/i.test(clean)) {
    return undefined;
  }
  return clean;
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(segment)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

/**
 * Extract npm/pnpm/yarn/bun package names being installed from a shell command string.
 * Supports chained commands (`&&`, `;`, `||`) and strips flags and version specifiers.
 */
export function extractNpmInstallPackages(command: string): string[] {
  const packages: string[] = [];
  const seen = new Set<string>();
  const segments = command.split(/\s*(?:&&|\|\||;|\|)\s*/);

  for (const seg of segments) {
    const tokens = tokenizeSegment(seg);
    if (tokens.length < 3) {
      continue;
    }
    // Skip leading env assignments (e.g. `NODE_ENV=dev npm install foo`) or `npx`/`sudo`.
    let idx = 0;
    while (idx < tokens.length && (/^[A-Za-z_][\w]*=/.test(tokens[idx]) || tokens[idx] === 'sudo')) {
      idx++;
    }
    if (idx + 2 >= tokens.length) {
      continue;
    }

    const bin = path.posix.basename(tokens[idx]);
    const sub = tokens[idx + 1];

    const isInstallCmd =
      (bin === 'npm' && (sub === 'install' || sub === 'i' || sub === 'add')) ||
      (bin === 'pnpm' && (sub === 'add' || sub === 'install' || sub === 'i')) ||
      (bin === 'yarn' && sub === 'add') ||
      (bin === 'bun' && (sub === 'add' || sub === 'install' || sub === 'i'));

    if (!isInstallCmd) {
      continue;
    }

    for (let j = idx + 2; j < tokens.length; j++) {
      const tok = tokens[j];
      if (tok === '--') {
        break;
      }
      if (tok.startsWith('-')) {
        if (FLAGS_WITH_VALUE.has(tok) && j + 1 < tokens.length) {
          j++;
        }
        continue;
      }
      const pkg = normalizeInstallArg(tok);
      if (pkg && !seen.has(pkg)) {
        seen.add(pkg);
        packages.push(pkg);
      }
    }
  }

  return packages;
}

function getJson(url: string, timeoutMs: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'friedcode-code-gate',
        },
      },
      (res) => {
        res.setEncoding('utf8');
        let body = '';
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      }
    );
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.end();
  });
}

function defaultCachePath(): string {
  return path.join(os.tmpdir(), 'code-gate-npm-cache.json');
}

function loadCache(cachePath: string | null): Record<string, CacheEntry> {
  if (!cachePath) {
    return {};
  }
  try {
    const raw = fs.readFileSync(cachePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, CacheEntry>) : {};
  } catch {
    return {};
  }
}

function saveCache(cachePath: string | null, cache: Record<string, CacheEntry>): void {
  if (!cachePath) {
    return;
  }
  try {
    fs.writeFileSync(cachePath, JSON.stringify(cache), 'utf8');
  } catch {
    // Non-fatal: cache write failure shouldn't break auditing.
  }
}

async function fetchPackageMetadata(
  pkgName: string,
  opts: {
    registryUrl: string;
    downloadsUrl: string;
    timeoutMs: number;
    nowMs: number;
  }
): Promise<PackageMetadata | undefined> {
  const encoded = encodeURIComponent(pkgName);
  const regRes = await getJson(`${opts.registryUrl}/${encoded}`, opts.timeoutMs);

  if (regRes.status === 404) {
    return {
      exists: false,
      installScripts: [],
      hasRepository: false,
    };
  }
  if (regRes.status !== 200) {
    return undefined;
  }

  let regJson: Record<string, any>;
  try {
    regJson = JSON.parse(regRes.body);
  } catch {
    return undefined;
  }

  const createdAt = typeof regJson?.time?.created === 'string' ? regJson.time.created : undefined;
  const createdMs = createdAt ? Date.parse(createdAt) : Number.NaN;
  const ageDays = Number.isFinite(createdMs)
    ? Math.max(0, Math.floor((opts.nowMs - createdMs) / (24 * 60 * 60 * 1000)))
    : undefined;

  const latestTag = regJson?.['dist-tags']?.latest;
  const latestMeta = latestTag ? regJson?.versions?.[latestTag] : undefined;
  const scriptsObj =
    latestMeta?.scripts && typeof latestMeta.scripts === 'object' ? latestMeta.scripts : {};
  const installScripts = ['preinstall', 'install', 'postinstall'].filter(
    k => typeof scriptsObj[k] === 'string' && scriptsObj[k].trim() !== ''
  );

  const hasRepository = Boolean(
    regJson?.repository &&
      (typeof regJson.repository === 'string'
        ? regJson.repository.trim() !== ''
        : typeof regJson.repository.url === 'string' && regJson.repository.url.trim() !== '')
  );

  let weeklyDownloads: number | undefined;
  try {
    const dlRes = await getJson(
      `${opts.downloadsUrl}/downloads/point/last-week/${encoded}`,
      opts.timeoutMs
    );
    if (dlRes.status === 200) {
      const dlJson = JSON.parse(dlRes.body);
      if (typeof dlJson?.downloads === 'number') {
        weeklyDownloads = dlJson.downloads;
      }
    } else if (dlRes.status === 404) {
      weeklyDownloads = 0;
    }
  } catch {
    // Non-fatal: evaluate without download count if downloads API is down.
  }

  return {
    exists: true,
    createdAt,
    ageDays,
    weeklyDownloads,
    installScripts,
    hasRepository,
  };
}

/** Pure risk evaluation over fetched npm metadata so policy thresholds are easy to test. */
export function evaluatePackageRisk(
  pkgName: string,
  meta: PackageMetadata,
  opts: {
    minAgeDays: number;
    minWeeklyDownloads: number;
    flagInstallScripts: boolean;
  }
): { severity: number; message: string } | undefined {
  if (!meta.exists) {
    return {
      severity: 1,
      message: `AI Quality Gate: Package '${pkgName}' does not exist on npm — possible hallucinated dependency / slopsquatting vector.`,
    };
  }

  if (
    meta.ageDays !== undefined &&
    meta.weeklyDownloads !== undefined &&
    meta.ageDays < opts.minAgeDays &&
    meta.weeklyDownloads < opts.minWeeklyDownloads
  ) {
    return {
      severity: 1,
      message: `AI Quality Gate: Possible slopsquatted package '${pkgName}' — published ${meta.ageDays} day(s) ago with only ${meta.weeklyDownloads} weekly downloads.`,
    };
  }

  if (
    opts.flagInstallScripts &&
    meta.installScripts.length > 0 &&
    ((meta.weeklyDownloads !== undefined && meta.weeklyDownloads < 10_000) ||
      (meta.ageDays !== undefined && meta.ageDays < 90))
  ) {
    return {
      severity: 1,
      message: `AI Quality Gate: New or low-adoption package '${pkgName}' runs lifecycle install script(s) (${meta.installScripts.join(', ')}) — verify before installing.`,
    };
  }

  if (
    meta.weeklyDownloads !== undefined &&
    meta.weeklyDownloads < 100 &&
    !meta.hasRepository
  ) {
    return {
      severity: 2,
      message: `AI Quality Gate: Package '${pkgName}' has very low adoption (${meta.weeklyDownloads} weekly downloads) and no linked source repository — verify it is legitimate.`,
    };
  }

  return undefined;
}

async function runWithConcurrency<T, R>(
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

/**
 * Audit newly added dependencies in a `package.json` document.
 * `baselinePkgJson` is the previous text (git HEAD, or undefined for a new
 * file). Offline mode and network failures return no findings.
 * Shared by the CLI, agent hooks, and the editor language server.
 */
export async function auditPackageJsonSlopsquat(
  baselinePkgJson: string | undefined,
  currentPkgJson: string,
  opts: SlopsquatOptions = {}
): Promise<Finding[]> {
  if (opts.offline) {
    return [];
  }
  const allow = new Set(opts.allowPackages ?? []);
  const added = extractAddedDependencies(baselinePkgJson, currentPkgJson, allow);
  return checkPackagesSlopsquat(added, opts);
}

/**
 * Audit a list of npm package names (with optional line/column locations)
 * against the npm registry + downloads API for slopsquatting risk.
 * Fails open on network errors or when `opts.offline` is true.
 */
export async function checkPackagesSlopsquat(
  packages: Array<{ name: string; line?: number; startChar?: number; endChar?: number }>,
  opts: SlopsquatOptions = {}
): Promise<Finding[]> {
  if (opts.offline || packages.length === 0) {
    return [];
  }

  const allowSet = new Set(opts.allowPackages ?? []);
  const targets = packages.filter(p => !allowSet.has(p.name));
  if (targets.length === 0) {
    return [];
  }

  const minAgeDays = opts.minAgeDays ?? 30;
  const minWeeklyDownloads = opts.minWeeklyDownloads ?? 1000;
  const flagInstallScripts = opts.flagInstallScripts ?? true;
  const registryUrl = (opts.registryUrl ?? DEFAULT_REGISTRY_URL).replace(/\/+$/, '');
  const downloadsUrl = (opts.downloadsUrl ?? DEFAULT_DOWNLOADS_URL).replace(/\/+$/, '');
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const nowMs = opts.nowMs ?? Date.now();
  const cachePath = opts.cachePath === undefined ? defaultCachePath() : opts.cachePath;

  const cache = loadCache(cachePath);
  let cacheDirty = false;
  let warnedNetwork = false;

  const maybeFindings = await runWithConcurrency(targets, SLOPSQUAT_CONCURRENCY, async (target) => {
    const cacheKey = `${registryUrl}|${target.name}`;
    const cached = cache[cacheKey];
    let meta: PackageMetadata | undefined;

    if (cached && nowMs - cached.fetchedAt < CACHE_TTL_MS) {
      meta = cached.metadata;
    } else {
      try {
        meta = await fetchPackageMetadata(target.name, {
          registryUrl,
          downloadsUrl,
          timeoutMs,
          nowMs,
        });
        if (meta) {
          cache[cacheKey] = { fetchedAt: nowMs, metadata: meta };
          cacheDirty = true;
        }
      } catch (err: any) {
        if (!warnedNetwork) {
          warnedNetwork = true;
          opts.logger?.warn(
            `[code-gate] Slopsquat check skipped (network unavailable: ${err?.message ?? err})`
          );
        }
        return undefined;
      }
    }

    if (!meta) {
      return undefined;
    }

    const risk = evaluatePackageRisk(target.name, meta, {
      minAgeDays,
      minWeeklyDownloads,
      flagInstallScripts,
    });
    if (!risk) {
      return undefined;
    }

    const line = target.line ?? 0;
    const startChar = target.startChar ?? 0;
    const endChar = target.endChar ?? target.name.length;

    return {
      severity: risk.severity,
      startLine: line,
      startChar,
      endLine: line,
      endChar,
      message: risk.message,
      code: 'slopsquat' as const,
      ruleId: 'slopsquat/npm',
      packageName: target.name,
    };
  });

  if (cacheDirty) {
    saveCache(cachePath, cache);
  }

  return maybeFindings.filter((f): f is NonNullable<typeof f> => f !== undefined);
}
