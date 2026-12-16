import test from 'node:test';
import * as assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

function findRepoRoot(): string {
  let dir = __dirname;
  while (true) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.name === 'ai-quality-gate') {
        return dir;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error('Could not locate repo root from ' + __dirname);
    }
    dir = parent;
  }
}

const repoRoot = findRepoRoot();
const cliPath = path.join(repoRoot, 'dist', 'cli.js');

function ensureCliBuilt(): void {
  if (!fs.existsSync(cliPath)) {
    execFileSync(process.execPath, [path.join(repoRoot, 'esbuild.js')], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function runCli(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: 'utf8' });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

test('CLI integration: git diff, staged, --base, --all, SARIF rules, and nested subdirectory execution', () => {
  ensureCliBuilt();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cli-'));
  try {
    git(repo, ['init']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test User']);

    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'tmp', dependencies: {} }), 'utf8');
    fs.mkdirSync(path.join(repo, 'src', 'nested'), { recursive: true });
    const targetFile = path.join(repo, 'src', 'nested', 'app.ts');
    // Commit a pre-existing secret on line 1.
    fs.writeFileSync(
      targetFile,
      'const legacy = "sk-abcdefghijklmnopqrstuvwxyz0123456789";\nexport const ok = 1;\n',
      'utf8'
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);
    const baseBranch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();

    // 1. Touch an unrelated clean line -> diff mode ignores pre-existing line 1 secret and exits 0.
    fs.writeFileSync(
      targetFile,
      'const legacy = "sk-abcdefghijklmnopqrstuvwxyz0123456789";\nexport const ok = 2;\n',
      'utf8'
    );
    assert.equal(runCli(repo, []).status, 0);

    // 2. --all audits the whole file and flags the committed secret (exit 1).
    const allRes = runCli(repo, ['--all', 'src/nested/app.ts', '--format', 'sarif']);
    assert.equal(allRes.status, 1);
    const sarif = JSON.parse(allRes.stdout);
    assert.equal(sarif.version, '2.1.0');
    assert.ok(Array.isArray(sarif.runs[0].tool.driver.rules) && sarif.runs[0].tool.driver.rules.length >= 6);
    const ruleIds = new Set(sarif.runs[0].tool.driver.rules.map((r: any) => r.id));
    assert.equal(ruleIds.has(sarif.runs[0].results[0].ruleId), true);

    // 3. Stage an unsafe eval() call and invoke CLI from a nested subdirectory.
    fs.writeFileSync(
      targetFile,
      'const legacy = "sk-abcdefghijklmnopqrstuvwxyz0123456789";\nexport function run(s: string) { return eval(s); }\n',
      'utf8'
    );
    git(repo, ['add', 'src/nested/app.ts']);
    const nestedCwd = path.join(repo, 'src', 'nested');
    const stagedNested = runCli(nestedCwd, ['--staged', '--format', 'json']);
    assert.equal(stagedNested.status, 1);
    const stagedJson = JSON.parse(stagedNested.stdout);
    assert.equal(stagedJson.summary.errors, 1);
    assert.equal(stagedJson.results[0].findings[0].code, 'unsafe');

    // 4. Commit on a feature branch and test --base <baseBranch>.
    git(repo, ['checkout', '-b', 'feat']);
    git(repo, ['commit', '-m', 'feat']);
    const baseRes = runCli(nestedCwd, ['--base', baseBranch]);
    assert.equal(baseRes.status, 1);

    // 5. Invalid flag exits 2.
    assert.equal(runCli(repo, ['--unknown-flag']).status, 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
