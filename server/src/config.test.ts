import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  applyConfigAndSuppressions,
  globToRegExp,
  isFileIgnored,
  loadConfig,
  normalizeConfig,
  parseSuppressions,
} from './config';
import type { Finding } from './checks';

test('globToRegExp and isFileIgnored match nested paths and globs', () => {
  assert.equal(globToRegExp('dist/**').test('dist/a/b.js'), true);
  assert.equal(globToRegExp('**/*.min.js').test('public/js/app.min.js'), true);
  assert.equal(globToRegExp('src/*.ts').test('src/a/b.ts'), false);

  const cfg = normalizeConfig(
    { ignore: ['dist/**', '**/*.generated.ts'] },
    '/repo/.codegate.json'
  );
  assert.equal(isFileIgnored('/repo/dist/cli.js', cfg), true);
  assert.equal(isFileIgnored('/repo/src/api.generated.ts', cfg), true);
  assert.equal(isFileIgnored('/repo/src/app.ts', cfg), false);
});

test('normalizeConfig applies strict preset and custom rule overrides', () => {
  const rec = normalizeConfig({});
  assert.equal(rec.rules['ai-cheat/ts-ignore'], 'warning');

  const strict = normalizeConfig({
    extends: 'strict',
    rules: { 'ai-cheat/as-any': 'off', 'ai-cheat/localhost': 'error' },
  });
  assert.equal(strict.rules['ai-cheat/ts-ignore'], 'error');
  assert.equal(strict.rules['ai-cheat/as-any'], 'off');
  assert.equal(strict.rules['ai-cheat/localhost'], 'error');
});

test('parseSuppressions requires a non-empty reason and supports line + file directives', () => {
  const text = [
    '/* code-gate-ignore-file ai-cheat/localhost: local fixture server */',
    '// code-gate-ignore ai-cheat/as-any: legacy untyped SDK response',
    'const x = raw as any;',
    '// code-gate-ignore ai-cheat/as-any',
    'const y = raw as any;',
    'const z = raw as any; // code-gate-ignore ai-cheat/as-any: inline reason',
  ].join('\n');

  const sup = parseSuppressions(text);
  assert.equal(sup.fileRules.has('ai-cheat/localhost'), true);
  assert.equal(sup.lineRules.get(2)?.has('ai-cheat/as-any'), true);
  // Missing `: <reason>` on line 3 must NOT suppress line 4.
  assert.equal(sup.lineRules.get(4), undefined);
  assert.equal(sup.lineRules.get(5)?.has('ai-cheat/as-any'), true);
});

test('applyConfigAndSuppressions filters suppressed/off findings and overrides severities', () => {
  const text = [
    '// code-gate-ignore ai-cheat/as-any: justified cast',
    'const a = x as any;',
    'const b = y as any;',
  ].join('\n');
  const findings: Finding[] = [
    { severity: 2, startLine: 1, startChar: 10, endLine: 1, endChar: 18, message: 'm1', code: 'ai-cheat', ruleId: 'ai-cheat/as-any' },
    { severity: 2, startLine: 2, startChar: 10, endLine: 2, endChar: 18, message: 'm2', code: 'ai-cheat', ruleId: 'ai-cheat/as-any' },
    { severity: 3, startLine: 2, startChar: 0, endLine: 2, endChar: 5, message: 'm3', code: 'ai-cheat', ruleId: 'ai-cheat/localhost' },
  ];
  const cfg = normalizeConfig({
    rules: {
      'ai-cheat/as-any': 'error',
      'ai-cheat/localhost': 'off',
    },
  });
  const out = applyConfigAndSuppressions(findings, text, cfg);
  assert.equal(out.length, 1);
  assert.equal(out[0].startLine, 2);
  assert.equal(out[0].severity, 1);
});

test('loadConfig walks up to nearest .codegate.json and invalidates on mtime change', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cfg-'));
  try {
    fs.mkdirSync(path.join(root, '.git'));
    const nested = path.join(root, 'src', 'app.ts');
    fs.mkdirSync(path.dirname(nested), { recursive: true });
    fs.writeFileSync(nested, 'export const x = 1;\n', 'utf8');

    const cfgPath = path.join(root, '.codegate.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ extends: 'strict', allowPackages: ['internal-sdk'] }),
      'utf8'
    );

    const loaded = loadConfig(nested);
    assert.equal(loaded.extends, 'strict');
    assert.deepEqual(loaded.allowPackages, ['internal-sdk']);

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ extends: 'recommended', allowPackages: ['updated-sdk'] }),
      'utf8'
    );
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(cfgPath, future, future);

    const reloaded = loadConfig(nested);
    assert.equal(reloaded.extends, 'recommended');
    assert.deepEqual(reloaded.allowPackages, ['updated-sdk']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
