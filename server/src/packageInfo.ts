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

function extractTsconfigAliases(tsconfigPath: string, data: unknown): string[] {
  if (!data || typeof data !== 'object') {
    return [];
  }
  const obj = data as Record<string, unknown>;
  const compilerOptions =
    obj.compilerOptions && typeof obj.compilerOptions === 'object'
      ? (obj.compilerOptions as Record<string, unknown>)
      : undefined;
  if (!compilerOptions) {
    return [];
  }

  const prefixes = new Set<string>();

  if (compilerOptions.paths && typeof compilerOptions.paths === 'object') {
    for (const pattern of Object.keys(compilerOptions.paths as Record<string, unknown>)) {
      const prefix = pattern.replace(/\*.*$/, '');
      if (prefix) {
        prefixes.add(prefix);
      }
    }
  }

  if (typeof compilerOptions.baseUrl === 'string' && compilerOptions.baseUrl.trim() !== '') {
    const baseDir = path.resolve(path.dirname(tsconfigPath), compilerOptions.baseUrl);
    try {
      if (existsSync(baseDir) && statSync(baseDir).isDirectory()) {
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
      }
    } catch {
      // Ignore unreadable baseUrl directory.
    }
  }

  return Array.from(prefixes);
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

  const allPaths = tsconfigPath ? [...pkgPaths, tsconfigPath] : [...pkgPaths];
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

  let pathAliasPrefixes: string[] = [];
  if (tsconfigPath) {
    const parsedTs = readJsonCached(tsconfigPath, true);
    if (parsedTs.ok) {
      pathAliasPrefixes = extractTsconfigAliases(tsconfigPath, parsedTs.data);
    }
  }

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
