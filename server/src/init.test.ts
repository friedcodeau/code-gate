import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runInit } from './init';

test('runInit merges hooks non-destructively into existing Claude/Cursor configs and is idempotent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-init-'));
  try {
    fs.mkdirSync(path.join(dir, '.git', 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.cursor'), { recursive: true });

    // Pre-existing user Claude & Cursor hooks + custom pre-commit hook.
    fs.writeFileSync(
      path.join(dir, '.claude', 'settings.json'),
      JSON.stringify({
        permissions: { allow: ['Read'] },
        hooks: {
          PostToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo custom' }] }],
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, '.cursor', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: { afterFileEdit: [{ command: './my-hook.sh' }] },
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho custom\n', 'utf8');

    const first = runInit({ cwd: dir, all: true });
    assert.equal(first.updated.length, 3); // .codegate.json, .claude/settings.json, .cursor/hooks.json
    assert.equal(first.skipped.length, 1); // custom pre-commit not clobbered without --force

    const claude = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    assert.deepEqual(claude.permissions, { allow: ['Read'] });
    assert.equal(claude.hooks.PostToolUse.length, 2);
    assert.equal(claude.hooks.PreToolUse.length, 1);
    assert.equal(claude.hooks.Stop.length, 1);

    const cursor = JSON.parse(fs.readFileSync(path.join(dir, '.cursor', 'hooks.json'), 'utf8'));
    assert.equal(cursor.version, 1);
    assert.equal(cursor.hooks.afterFileEdit.length, 2);
    assert.equal(cursor.hooks.beforeShellExecution.length, 1);

    // Custom pre-commit preserved.
    assert.ok(fs.readFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), 'utf8').includes('echo custom'));

    // Re-running init is completely idempotent (no duplicate hooks added).
    const second = runInit({ cwd: dir, all: true });
    assert.equal(second.updated.length, 0);
    const claudeAfter = JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'));
    assert.equal(claudeAfter.hooks.PostToolUse.length, 2);

    // Passing --force overwrites pre-commit hook cleanly.
    const forced = runInit({ cwd: dir, preCommit: true, force: true });
    assert.equal(forced.updated.length, 1);
    assert.ok(fs.readFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), 'utf8').includes('@friedcodeau/code-gate'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
