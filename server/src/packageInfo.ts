// Resolves the declared dependency set from the nearest package.json above a
// given file, for the hallucinated-import check in checks.ts. Shared by the
// LSP server (long-running, so cached by mtime) and the CLI (single run).

import { readFileSync, statSync, existsSync } from 'fs';
import * as path from 'path';

interface CacheEntry {
  deps: Set<string>;
  mtimeMs: number;
}

const cache = new Map<string, CacheEntry>();

function findPackageJson(startDir: string): string | undefined {
  let dir = startDir;
  while (true) {
    const candidate = path.join(dir, 'package.json');
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/**
 * Declared dependency names (merged across dependencies/devDependencies/
 * peerDependencies/optionalDependencies) from the nearest package.json found
 * by walking up from `filePath`'s directory. Cached per package.json path,
 * invalidated when its mtime changes. Returns an empty set if no
 * package.json is found or it can't be parsed.
 */
export function loadDeclaredPackages(filePath: string): Set<string> {
  const pkgPath = findPackageJson(path.dirname(filePath));
  if (!pkgPath) {
    return new Set();
  }
  try {
    const mtimeMs = statSync(pkgPath).mtimeMs;
    const cached = cache.get(pkgPath);
    if (cached && cached.mtimeMs === mtimeMs) {
      return cached.deps;
    }
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const deps = new Set<string>();
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const obj = pkg[field];
      if (obj && typeof obj === 'object') {
        for (const name of Object.keys(obj)) {
          deps.add(name);
        }
      }
    }
    // `engines.vscode` marks this as a VS Code extension — `vscode` is then a
    // virtual module supplied by the extension host at runtime, not an npm
    // dependency, so it would otherwise always look "unknown".
    if (pkg.engines && typeof pkg.engines === 'object' && typeof pkg.engines.vscode === 'string') {
      deps.add('vscode');
    }
    cache.set(pkgPath, { deps, mtimeMs });
    return deps;
  } catch {
    return new Set();
  }
}
