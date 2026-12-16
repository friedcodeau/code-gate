import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  auditPackageJsonSlopsquat,
  checkPackagesSlopsquat,
  extractAddedDependencies,
  extractNpmInstallPackages,
} from './slopsquat';

function startMockRegistry(): Promise<{
  url: string;
  getHitCount: (pkg: string) => number;
  close: () => Promise<void>;
}> {
  const hits = new Map<string, number>();
  const now = Date.now();
  const daysAgo = (d: number) => new Date(now - d * 24 * 60 * 60 * 1000).toISOString();

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = req.url ?? '';
      if (reqUrl.startsWith('/downloads/point/last-week/')) {
        const pkg = decodeURIComponent(reqUrl.slice('/downloads/point/last-week/'.length));
        const counts: Record<string, number> = {
          'popular-pkg': 500_000,
          'fresh-slop': 12,
          'script-risk': 250,
          'no-repo-pkg': 25,
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ downloads: counts[pkg] ?? 0, package: pkg }));
        return;
      }

      const pkg = decodeURIComponent(reqUrl.slice(1));
      hits.set(pkg, (hits.get(pkg) ?? 0) + 1);

      if (pkg === 'ghost-hallucinated-pkg') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }

      const db: Record<string, any> = {
        'popular-pkg': {
          time: { created: daysAgo(1200) },
          'dist-tags': { latest: '1.0.0' },
          repository: { url: 'https://github.com/example/popular-pkg' },
          versions: { '1.0.0': { scripts: {} } },
        },
        'fresh-slop': {
          time: { created: daysAgo(3) },
          'dist-tags': { latest: '0.0.1' },
          repository: { url: 'https://github.com/example/fresh-slop' },
          versions: { '0.0.1': { scripts: {} } },
        },
        'script-risk': {
          time: { created: daysAgo(200) },
          'dist-tags': { latest: '1.0.0' },
          repository: { url: 'https://github.com/example/script-risk' },
          versions: { '1.0.0': { scripts: { postinstall: 'node steal.js' } } },
        },
        'no-repo-pkg': {
          time: { created: daysAgo(400) },
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': { scripts: {} } },
        },
      };

      const entry = db[pkg];
      if (!entry) {
        res.writeHead(404);
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(entry));
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind mock registry'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        getHitCount: (pkg: string) => hits.get(pkg) ?? 0,
        close: () => new Promise<void>(r => server.close(() => r())),
      });
    });
  });
}

test('extractAddedDependencies detects newly added npm packages and skips local/workspace/allowed deps', () => {
  const baseline = JSON.stringify({
    dependencies: { zod: '^3.0.0' },
  }, null, 2);
  const current = JSON.stringify({
    dependencies: {
      zod: '^3.0.0',
      'new-pkg': '^1.0.0',
      'local-lib': 'workspace:*',
      'file-lib': 'file:../local',
      'allowed-pkg': '^1.0.0',
    },
  }, null, 2);

  const added = extractAddedDependencies(baseline, current, new Set(['allowed-pkg']));
  assert.equal(added.length, 1);
  assert.equal(added[0].name, 'new-pkg');
  assert.ok(added[0].line > 0);
});

test('extractNpmInstallPackages parses npm/pnpm/yarn/bun install commands and strips flags & versions', () => {
  assert.deepEqual(
    extractNpmInstallPackages('npm install -D zod@^3.22.0 @scope/pkg@1.2.3 --registry https://r.example.com'),
    ['zod', '@scope/pkg']
  );
  assert.deepEqual(
    extractNpmInstallPackages('cd app && pnpm add express && yarn add -W chalk@5.0.0 && bun add ./local-pkg'),
    ['express', 'chalk']
  );
  assert.deepEqual(extractNpmInstallPackages('npm test && git status'), []);
});

test('checkPackagesSlopsquat flags 404, fresh/low-dl, install-script, and no-repo packages with caching and offline fail-open', async () => {
  const srv = await startMockRegistry();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-slop-cache-'));
  const cachePath = path.join(cacheDir, 'cache.json');

  try {
    const findings = await checkPackagesSlopsquat(
      [
        { name: 'popular-pkg' },
        { name: 'ghost-hallucinated-pkg' },
        { name: 'fresh-slop' },
        { name: 'script-risk' },
        { name: 'no-repo-pkg' },
      ],
      { registryUrl: srv.url, downloadsUrl: srv.url, cachePath }
    );

    assert.equal(findings.length, 4);
    const byMsg = (sub: string) => findings.find(f => f.message.includes(sub));

    assert.equal(byMsg('ghost-hallucinated-pkg')?.severity, 1);
    assert.equal(byMsg('fresh-slop')?.severity, 1);
    assert.equal(byMsg('script-risk')?.severity, 1);
    assert.equal(byMsg('no-repo-pkg')?.severity, 2);
    assert.equal(byMsg('popular-pkg'), undefined);

    // Second run should hit local cache without calling the mock registry again.
    const beforeHits = srv.getHitCount('fresh-slop');
    const cached = await checkPackagesSlopsquat([{ name: 'fresh-slop' }], {
      registryUrl: srv.url,
      downloadsUrl: srv.url,
      cachePath,
    });
    assert.equal(cached.length, 1);
    assert.equal(srv.getHitCount('fresh-slop'), beforeHits);

    // Offline mode skips all network calls and returns empty array.
    const offline = await checkPackagesSlopsquat([{ name: 'ghost-hallucinated-pkg' }], {
      registryUrl: srv.url,
      downloadsUrl: srv.url,
      cachePath: null,
      offline: true,
    });
    assert.equal(offline.length, 0);
  } finally {
    await srv.close();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('auditPackageJsonSlopsquat is the editor/CLI package.json check: new deps only, fail-open offline and when the registry is down', async () => {
  const srv = await startMockRegistry();
  try {
    const baseline = JSON.stringify({ dependencies: { 'popular-pkg': '^1.0.0' } });
    const current = JSON.stringify({
      dependencies: { 'popular-pkg': '^1.0.0', 'ghost-hallucinated-pkg': '^1.0.0' },
    });
    const findings = await auditPackageJsonSlopsquat(baseline, current, {
      registryUrl: srv.url,
      downloadsUrl: srv.url,
      cachePath: null,
    });
    assert.equal(findings.length, 1);
    assert.match(findings[0].message, /ghost-hallucinated-pkg/);
    assert.equal(findings[0].ruleId, 'slopsquat/npm');

    const offline = await auditPackageJsonSlopsquat(undefined, current, {
      offline: true,
      registryUrl: srv.url,
      cachePath: null,
    });
    assert.equal(offline.length, 0);

    const down = await auditPackageJsonSlopsquat(undefined, current, {
      registryUrl: 'http://127.0.0.1:9',
      downloadsUrl: 'http://127.0.0.1:9',
      timeoutMs: 200,
      cachePath: null,
    });
    assert.equal(down.length, 0);
  } finally {
    await srv.close();
  }
});
