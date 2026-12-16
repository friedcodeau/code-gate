import test from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { handleHookPayload } from './hooks';

function startNotFoundRegistry(): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if ((req.url ?? '').includes('safe-known-pkg')) {
        if ((req.url ?? '').startsWith('/downloads/')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ downloads: 250_000 }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            time: { created: '2020-01-01T00:00:00.000Z' },
            'dist-tags': { latest: '1.0.0' },
            repository: { url: 'https://github.com/example/safe' },
            versions: { '1.0.0': { scripts: {} } },
          })
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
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
        close: () => new Promise<void>(r => server.close(() => r())),
      });
    });
  });
}

test('Claude and Cursor pre-shell hooks block slopsquatted npm installs and allow safe ones', async () => {
  const srv = await startNotFoundRegistry();
  try {
    const opts = {
      slopsquatOptions: { registryUrl: srv.url, downloadsUrl: srv.url, cachePath: null },
    };

    // Claude PreToolUse blocks nonexistent package with exit code 2 + stderr.
    const claudeBlock = await handleHookPayload(
      'claude-pre-bash',
      { tool_input: { command: 'npm install hallucinated-fake-pkg' } },
      opts
    );
    assert.equal(claudeBlock.exitCode, 2);
    assert.ok(claudeBlock.stderr?.includes('hallucinated-fake-pkg'));

    // Claude PreToolUse allows established package.
    const claudeAllow = await handleHookPayload(
      'claude-pre-bash',
      { tool_input: { command: 'npm install safe-known-pkg' } },
      opts
    );
    assert.equal(claudeAllow.exitCode, 0);

    // Cursor beforeShellExecution emits permission: deny JSON.
    const cursorDeny = await handleHookPayload(
      'cursor-pre-shell',
      { command: 'pnpm add hallucinated-fake-pkg' },
      opts
    );
    assert.equal(cursorDeny.exitCode, 0);
    const denyJson = JSON.parse(cursorDeny.stdout ?? '{}');
    assert.equal(denyJson.permission, 'deny');
    assert.ok(denyJson.agentMessage.includes('hallucinated-fake-pkg'));

    // Cursor beforeShellExecution emits permission: allow JSON for safe command.
    const cursorAllow = await handleHookPayload(
      'cursor-pre-shell',
      { command: 'npm test' },
      opts
    );
    assert.equal(cursorAllow.exitCode, 0);
    assert.equal(JSON.parse(cursorAllow.stdout ?? '{}').permission, 'allow');
  } finally {
    await srv.close();
  }
});

test('Claude post-edit, Claude stop (with loop guard), and Cursor afterFileEdit hooks audit edits', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-hook-'));
  try {
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });

    const file = path.join(repo, 'app.ts');
    fs.writeFileSync(file, 'export const ok = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // Introduce an unsafe eval() call.
    fs.writeFileSync(file, 'export const ok = 1;\nexport const bad = (x: string) => eval(x);\n', 'utf8');

    const postEdit = await handleHookPayload(
      'claude-post-edit',
      { tool_input: { file_path: file } },
      { cwd: repo, offline: true }
    );
    assert.equal(postEdit.exitCode, 2);
    assert.ok(postEdit.stderr?.includes('unsafe/eval'));

    const cursorAfter = await handleHookPayload(
      'cursor-after-edit',
      { file_path: file },
      { cwd: repo, offline: true }
    );
    assert.equal(cursorAfter.exitCode, 0);
    assert.ok(cursorAfter.stderr?.includes('unsafe/eval'));

    // Claude Stop blocks dirty working tree with exit code 2...
    const stopBlock = await handleHookPayload('claude-stop', {}, { cwd: repo, offline: true });
    assert.equal(stopBlock.exitCode, 2);

    // ...and exits 0 when stop_hook_active is true to prevent infinite loops.
    const stopLoopGuard = await handleHookPayload(
      'claude-stop',
      { stop_hook_active: true },
      { cwd: repo, offline: true }
    );
    assert.equal(stopLoopGuard.exitCode, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
