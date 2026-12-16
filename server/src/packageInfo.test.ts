import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadPackageContext } from './packageInfo';

test('loadPackageContext returns undefined for standalone files without package.json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-standalone-'));
  try {
    const file = path.join(tmpDir, 'script.ts');
    fs.writeFileSync(file, 'import x from "zod";\n', 'utf8');
    assert.equal(loadPackageContext(file), undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadPackageContext returns undefined when nearest package.json has invalid JSON', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-badpkg-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{ invalid json', 'utf8');
    const file = path.join(tmpDir, 'app.ts');
    assert.equal(loadPackageContext(file), undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadPackageContext merges monorepo workspace deps, tsconfig JSONC paths/baseUrl, and subpath imports', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mono-'));
  try {
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'mono',
        workspaces: ['packages/*'],
        dependencies: { zod: '^3.0.0' },
        engines: { vscode: '^1.85.0' },
      }),
      'utf8'
    );

    const pkgDir = path.join(root, 'packages', 'web');
    const srcDir = path.join(pkgDir, 'src');
    const compDir = path.join(srcDir, 'components');
    fs.mkdirSync(compDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({
        name: '@mono/web',
        dependencies: { react: '^18.0.0' },
        imports: { '#internal/*': './src/internal/*.js' },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(pkgDir, 'tsconfig.json'),
      `{
        // JSONC line comment
        "compilerOptions": {
          /* JSONC block comment */
          "baseUrl": "./src",
          "paths": {
            "@/*": ["./src/*"],
            "@config": ["./src/config.ts"],
          },
        },
      }`,
      'utf8'
    );

    const target = path.join(srcDir, 'index.ts');
    const ctx = loadPackageContext(target);
    assert.ok(ctx);
    assert.equal(ctx.declaredPackages.has('react'), true);
    assert.equal(ctx.declaredPackages.has('zod'), true);
    assert.equal(ctx.declaredPackages.has('vscode'), true);
    assert.equal(ctx.pathAliasPrefixes.includes('@/'), true);
    assert.equal(ctx.pathAliasPrefixes.includes('@config'), true);
    assert.equal(ctx.pathAliasPrefixes.includes('components'), true);
    assert.equal(ctx.subpathImports.has('#internal/*'), true);

    // Verify mtime invalidation updates cached dependencies.
    const pkgFile = path.join(pkgDir, 'package.json');
    fs.writeFileSync(
      pkgFile,
      JSON.stringify({
        name: '@mono/web',
        dependencies: { react: '^18.0.0', express: '^4.0.0' },
      }),
      'utf8'
    );
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(pkgFile, future, future);
    const updated = loadPackageContext(target);
    assert.ok(updated);
    assert.equal(updated.declaredPackages.has('express'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
