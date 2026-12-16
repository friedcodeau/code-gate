// Resolves declared dependencies, TypeScript/JS path aliases, and package.json
// subpath imports for a file by walking up to the workspace / git root.
// Shared by the LSP server (long-running, mtime-cached) and the CLI.

import { readFileSync, statSync, existsSync, readdirSync } from 'fs';
import * as path from 'path';

export interface PackageContext {
  declaredPackages: Set<string>;
  pathAliasPrefixes: string[];
  subpathImports: Set<string>;
}

interface ParsedFileCache {
  mtimeMs: number;
  data: unknown;
}

interface ContextCacheEntry {
  mtimes: number[];
  context: PackageContext;
}

const parsedFileCache = new Map<string, ParsedFileCache>();
const contextCache = new Map<string, ContextCacheEntry>();

function stripJsonc(raw: string): string {
  // 1. Strip // and /* */ comments outside JSON strings.
  let noComments = '';
  let inString = false;
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    const next = raw[i + 1];
    if (inString) {
      if (c === '\\' && next !== undefined) {
        noComments += c + next;
        i += 2;
        continue;
      }
      if (c === '"') {
        inString = false;
      }
      noComments += c;
      i++;
    } else if (c === '"') {
      inString = true;
      noComments += c;
      i++;
    } else if (c === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') {
        i++;
      }
    } else if (c === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
        if (raw[i] === '\n') {
          noComments += '\n';
        }
        i++;
      }
      i += 2;
    } else {
      noComments += c;
      i++;
    }
  }

  // 2. Strip trailing commas before } or ] outside strings.
  let out = '';
  inString = false;
  for (let j = 0; j < noComments.length; j++) {
    const c = noComments[j];
    if (inString) {
      if (c === '\\' && j + 1 < noComments.length) {
        out += c + noComments[j + 1];
        j++;
        continue;
      }
      if (c === '"') {
        inString = false;
      }
      out += c;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === ',') {
      let k = j + 1;
      while (k < noComments.length && /\s/.test(noComments[k])) {
        k++;
      }
      if (noComments[k] === '}' || noComments[k] === ']') {
        continue;
      }
      out += c;
    } else {
      out += c;
    }
  }
  return out;
}

function readJsonCached(filePath: string, allowJsonc: boolean): { ok: true; mtimeMs: number; data: unknown } | { ok: false } {
  try {
    const mtimeMs = statSync(filePath).mtimeMs;
    const cached = parsedFileCache.get(filePath);
    if (cached && cached.mtimeMs === mtimeMs) {
      return { ok: true, mtimeMs, data: cached.data };
    }
    const raw = readFileSync(filePath, 'utf8');
    const data = JSON.parse(allowJsonc ? stripJsonc(raw) : raw);
    parsedFileCache.set(filePath, { mtimeMs, data });
    return { ok: true, mtimeMs, data };
  } catch {
    return { ok: false };
  }
}

interface WalkResult {
  pkgPaths: string[];
  tsconfigPath: string | undefined;
}

function walkAncestors(startDir: string): WalkResult {
  const pkgPaths: string[] = [];
  let tsconfigPath: string | undefined;
  let dir = path.resolve(startDir);

  while (true) {
    const pkgCandidate = path.join(dir, 'package.json');
    let hasWorkspaces = false;

    if (existsSync(pkgCandidate)) {
      pkgPaths.push(pkgCandidate);
      const parsed = readJsonCached(pkgCandidate, false);
      if (parsed.ok && parsed.data && typeof parsed.data === 'object') {
        const obj = parsed.data as Record<string, unknown>;
        if (obj.workspaces !== undefined) {
          hasWorkspaces = true;
        }
      }
    }

    if (!tsconfigPath) {
      const tsCandidate = path.join(dir, 'tsconfig.json');
      const jsCandidate = path.join(dir, 'jsconfig.json');
      if (existsSync(tsCandidate)) {
        tsconfigPath = tsCandidate;
      } else if (existsSync(jsCandidate)) {
        tsconfigPath = jsCandidate;
      }
    }

    const hasGit = existsSync(path.join(dir, '.git'));
    if (hasGit || hasWorkspaces) {
      break;
    }

    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  return { pkgPaths, tsconfigPath };
}

interface TsconfigFile {
  filePath: string;
  data: unknown;
}

function compilerOptionsOf(data: unknown): Record<string, unknown> | undefined {
  if (!data || typeof data !== 'object') {
    return undefined;
  }
  const compilerOptions = (data as Record<string, unknown>).compilerOptions;
  if (!compilerOptions || typeof compilerOptions !== 'object') {
    return undefined;
  }
  return compilerOptions as Record<string, unknown>;
}

function extendsList(data: unknown): string[] {
  if (!data || typeof data !== 'object') {
    return [];
  }
  const value = (data as Record<string, unknown>).extends;
  if (typeof value === 'string' && value.trim() !== '') {
    return [value.trim()];
  }
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map(item => item.trim());
  }
  return [];
}

/** Resolve a tsconfig `extends` spec to a file, including a chain of relative paths. */
function resolveExtendsSpec(fromFile: string, spec: string): string | undefined {
  const candidates: string[] = [];
  if (spec.startsWith('.') || path.isAbsolute(spec)) {
    const abs = path.resolve(path.dirname(fromFile), spec);
    candidates.push(abs);
    if (!abs.endsWith('.json')) {
      candidates.push(`${abs}.json`);
    }
  } else {
    let dir = path.dirname(fromFile);
    for (;;) {
      const base = path.join(dir, 'node_modules', spec);
      candidates.push(base);
      if (!base.endsWith('.json')) {
        candidates.push(`${base}.json`);
        candidates.push(path.join(base, 'tsconfig.json'));
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}

/**
 * Configs from the base of the `extends` chain to `entry` itself.
 * TypeScript replaces `paths` / `baseUrl` when a closer config sets them,
 * so callers apply this list in order. Cycles are ignored.
 */
function collectTsconfigChain(entry: string, stack: string[] = []): TsconfigFile[] {
  const resolved = path.resolve(entry);
  if (stack.includes(resolved)) {
    return [];
  }
  const parsed = readJsonCached(resolved, true);
  if (!parsed.ok) {
    return [];
  }
  const nextStack = [...stack, resolved];
  const bases: TsconfigFile[] = [];
  for (const spec of extendsList(parsed.data)) {
    const next = resolveExtendsSpec(resolved, spec);
    if (next) {
      bases.push(...collectTsconfigChain(next, nextStack));
    }
  }
  return [...bases, { filePath: resolved, data: parsed.data }];
}

function addBaseUrlPrefixes(prefixes: Set<string>, baseDir: string): void {
  try {
    if (!existsSync(baseDir) || !statSync(baseDir).isDirectory()) {
      return;
    }
    for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue;
      }
      if (entry.isDirectory()) {
        prefixes.add(entry.name);
      } else if (
        entry.isFile() &&
        /\.(?:[cm]?[jt]sx?)$/.test(entry.name) &&
        !/\.d\.[cm]?ts$/.test(entry.name)
      ) {
        prefixes.add(entry.name.replace(/\.(?:[cm]?[jt]sx?)$/, ''));
      }
    }
  } catch {
    // Ignore unreadable baseUrl directory.
  }
}

function aliasesFromTsconfig(tsconfigPath: string): { prefixes: string[]; files: string[] } {
  const chain = collectTsconfigChain(tsconfigPath);
  const files = chain.length > 0 ? chain.map(cfg => cfg.filePath) : [path.resolve(tsconfigPath)];
  let paths: Record<string, unknown> | undefined;
  let baseUrlDir: string | undefined;

  for (const cfg of chain) {
    const compilerOptions = compilerOptionsOf(cfg.data);
    if (!compilerOptions) {
      continue;
    }
    if (
      Object.prototype.hasOwnProperty.call(compilerOptions, 'paths') &&
      compilerOptions.paths &&
      typeof compilerOptions.paths === 'object'
    ) {
      paths = compilerOptions.paths as Record<string, unknown>;
    }
    if (typeof compilerOptions.baseUrl === 'string' && compilerOptions.baseUrl.trim() !== '') {
      baseUrlDir = path.resolve(path.dirname(cfg.filePath), compilerOptions.baseUrl);
    }
  }

  const prefixes = new Set<string>();
  if (paths) {
    for (const pattern of Object.keys(paths)) {
      const prefix = pattern.replace(/\*.*$/, '');
      if (prefix) {
        prefixes.add(prefix);
      }
    }
  }
  if (baseUrlDir) {
    addBaseUrlPrefixes(prefixes, baseUrlDir);
  }
  return { prefixes: Array.from(prefixes), files };
}

/**
 * Load declared packages, tsconfig/jsconfig path aliases, and package.json
 * `#` subpath imports for `filePath` by walking up to the git/workspace root.
 *
 * Returns `undefined` when no `package.json` exists in any ancestor directory
 * (e.g. a standalone script) or when the nearest `package.json` cannot be
 * parsed yet (e.g. mid-edit), so callers skip the import check rather than
 * flagging every import as hallucinated.
 */
export function loadPackageContext(filePath: string): PackageContext | undefined {
  const { pkgPaths, tsconfigPath } = walkAncestors(path.dirname(filePath));
  if (pkgPaths.length === 0) {
    return undefined;
  }

  const aliasInfo = tsconfigPath ? aliasesFromTsconfig(tsconfigPath) : undefined;
  const allPaths = aliasInfo ? [...pkgPaths, ...aliasInfo.files] : [...pkgPaths];
  const mtimes: number[] = [];
  for (const p of allPaths) {
    try {
      mtimes.push(statSync(p).mtimeMs);
    } catch {
      return undefined;
    }
  }

  const cacheKey = allPaths.join('\0');
  const cached = contextCache.get(cacheKey);
  if (
    cached &&
    cached.mtimes.length === mtimes.length &&
    cached.mtimes.every((m, idx) => m === mtimes[idx])
  ) {
    return cached.context;
  }

  const declaredPackages = new Set<string>();
  const subpathImports = new Set<string>();

  for (let i = 0; i < pkgPaths.length; i++) {
    const parsed = readJsonCached(pkgPaths[i], false);
    if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object') {
      if (i === 0) {
        return undefined;
      }
      continue;
    }
    const pkg = parsed.data as Record<string, unknown>;
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const obj = pkg[field];
      if (obj && typeof obj === 'object') {
        for (const name of Object.keys(obj as Record<string, unknown>)) {
          declaredPackages.add(name);
        }
      }
    }
    if (pkg.engines && typeof pkg.engines === 'object') {
      const engines = pkg.engines as Record<string, unknown>;
      if (typeof engines.vscode === 'string') {
        declaredPackages.add('vscode');
      }
    }
    if (pkg.imports && typeof pkg.imports === 'object') {
      for (const key of Object.keys(pkg.imports as Record<string, unknown>)) {
        subpathImports.add(key);
      }
    }
  }

  const pathAliasPrefixes = aliasInfo?.prefixes ?? [];

  const context: PackageContext = {
    declaredPackages,
    pathAliasPrefixes,
    subpathImports,
  };
  contextCache.set(cacheKey, { mtimes, context });
  return context;
}

/**
 * Convenience helper returning just the declared package names for `filePath`,
 * or `undefined` when no `package.json` could be resolved/parsed.
 */
export function loadDeclaredPackages(filePath: string): Set<string> | undefined {
  return loadPackageContext(filePath)?.declaredPackages;
}
