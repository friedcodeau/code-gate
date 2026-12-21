import test from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { auditWorkspaceAllFiles, auditWorkspaceGitDiff, pathToUri } from './workspaceAudit';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

test('auditWorkspaceGitDiff scans modified and untracked unopened files while respecting HEAD baseline and ignore globs', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ws-'));
  try {
    git(repo, ['init']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);

    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'ws-test', dependencies: {} }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, '.codegate.json'),
      JSON.stringify({ ignore: ['ignored/**'] }),
      'utf8'
    );
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'ignored'), { recursive: true });

    const existingFile = path.join(repo, 'src', 'existing.ts');
    fs.writeFileSync(
      existingFile,
      'const legacy = "sk-abcdefghijklmnopqrstuvwxyz0123456789";\nexport const ok = 1;\n',
      'utf8'
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    // Modify existing file cleanly on line 2 (pre-existing secret on line 1 should stay out of diff scope),
    // add an untracked file with eval(), and add an ignored file with eval().
    fs.writeFileSync(
      existingFile,
      'const legacy = "sk-abcdefghijklmnopqrstuvwxyz0123456789";\nexport const ok = 2;\n',
      'utf8'
    );
    const untrackedFile = path.join(repo, 'src', 'new-agent-file.ts');
    fs.writeFileSync(untrackedFile, 'export function run(x: string) { return eval(x); }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'ignored', 'skip.ts'), 'eval("ignored");\n', 'utf8');

    const diffRes = await auditWorkspaceGitDiff(repo, { offline: true });
    assert.equal(diffRes.filesWithFindings, 1);
    assert.equal(diffRes.totalFindings, 1);
    const flagged = diffRes.entries.find((e) => e.findings.length > 0);
    assert.equal(flagged?.uri, pathToUri(untrackedFile));
    assert.equal(flagged?.findings[0].ruleId, 'unsafe/eval');

    // Full workspace scan catches both the pre-existing secret and the new eval(), still skipping ignored/.
    const allRes = await auditWorkspaceAllFiles(repo, { offline: true });
    assert.equal(allRes.filesWithFindings, 2);
    assert.equal(allRes.totalFindings, 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
