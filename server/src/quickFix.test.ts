import test from 'node:test';
import * as assert from 'node:assert/strict';
import {
  buildAgentFixPrompt,
  buildAiCheatQuickFix,
  buildAllowPackageConfigEdit,
  buildFileSuppressionEdit,
  buildLineSuppressionEdit,
  buildRemovePackageJsonDepEdit,
  buildSecretQuickFixEdit,
  inferEnvVarName,
  RangeTextEdit,
} from './quickFix';

function applyEdit(line: string, startChar: number, endChar: number): string {
  const edit = buildSecretQuickFixEdit(line, startChar, endChar);
  return line.slice(0, edit.startChar) + edit.newText + line.slice(edit.endChar);
}

function applyRangeEdit(text: string, edit: RangeTextEdit): string {
  const lines = text.split('\n');
  const offsetOf = (line: number, char: number) => {
    let offset = 0;
    for (let i = 0; i < line; i++) {
      offset += lines[i].length + 1;
    }
    return offset + char;
  };
  const start = offsetOf(edit.startLine, edit.startChar);
  const end = offsetOf(edit.endLine, edit.endChar);
  return text.slice(0, start) + edit.newText + text.slice(end);
}

test('buildSecretQuickFixEdit removes enclosing double, single, and backtick quotes', () => {
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';

  const dbl = `const openaiApiKey = "${secret}";`;
  const dblStart = dbl.indexOf(secret);
  assert.equal(
    applyEdit(dbl, dblStart, dblStart + secret.length),
    'const openaiApiKey = process.env.OPENAI_API_KEY;'
  );

  const sgl = `const token = '${secret}';`;
  const sglStart = sgl.indexOf(secret);
  assert.equal(
    applyEdit(sgl, sglStart, sglStart + secret.length),
    'const token = process.env.TOKEN;'
  );

  const bt = `const key = \`${secret}\`;`;
  const btStart = bt.indexOf(secret);
  assert.equal(
    applyEdit(bt, btStart, btStart + secret.length),
    'const key = process.env.KEY;'
  );
});

test('buildSecretQuickFixEdit interpolates embedded secrets inside backticks and quotes', () => {
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';

  const bt = `const authHeader = \`Bearer ${secret}\`;`;
  const btStart = bt.indexOf(secret);
  assert.equal(
    applyEdit(bt, btStart, btStart + secret.length),
    'const authHeader = `Bearer ${process.env.AUTH_HEADER}`;'
  );

  const dbl = `const authHeader = "Bearer ${secret}!";`;
  const dblStart = dbl.indexOf(secret);
  assert.equal(
    applyEdit(dbl, dblStart, dblStart + secret.length),
    'const authHeader = `Bearer ${process.env.AUTH_HEADER}!`;'
  );
});

test('buildSecretQuickFixEdit handles unquoted secrets and fallback env var names', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----';
  assert.equal(applyEdit(pem, 0, pem.length), 'process.env.YOUR_SECRET_KEY');
  assert.equal(inferEnvVarName('send("sk-123")', 6), 'YOUR_SECRET_KEY');
});

test('buildLineSuppressionEdit and buildFileSuppressionEdit preserve indentation and shebang', () => {
  const src = 'function f() {\n  const x = raw as any;\n}';
  const lineEdit = buildLineSuppressionEdit(src, 1, 'ai-cheat/as-any');
  assert.equal(
    applyRangeEdit(src, lineEdit),
    'function f() {\n  // code-gate-ignore ai-cheat/as-any: TODO explain justification\n  const x = raw as any;\n}'
  );

  const withShebang = '#!/usr/bin/env node\nconst x = 1;\n';
  const fileEdit = buildFileSuppressionEdit(withShebang, 'ai-cheat/localhost');
  assert.equal(
    applyRangeEdit(withShebang, fileEdit),
    '#!/usr/bin/env node\n/* code-gate-ignore-file ai-cheat/localhost: TODO explain justification */\nconst x = 1;\n'
  );
});

test('buildRemovePackageJsonDepEdit keeps valid JSON for middle and trailing entries', () => {
  const pkg = [
    '{',
    '  "dependencies": {',
    '    "zod": "^3.0.0",',
    '    "evil-slop-pkg": "^1.0.0"',
    '  }',
    '}',
  ].join('\n');

  const editLast = buildRemovePackageJsonDepEdit(pkg, 3);
  assert.ok(editLast);
  const afterLast = applyRangeEdit(pkg, editLast!);
  assert.deepEqual(JSON.parse(afterLast), { dependencies: { zod: '^3.0.0' } });

  const editFirst = buildRemovePackageJsonDepEdit(pkg, 2);
  assert.ok(editFirst);
  const afterFirst = applyRangeEdit(pkg, editFirst!);
  assert.deepEqual(JSON.parse(afterFirst), { dependencies: { 'evil-slop-pkg': '^1.0.0' } });
});

test('buildAllowPackageConfigEdit creates or appends deduplicated allowPackages', () => {
  const fresh = JSON.parse(buildAllowPackageConfigEdit(undefined, 'internal-sdk'));
  assert.deepEqual(fresh.allowPackages, ['internal-sdk']);

  const merged = JSON.parse(
    buildAllowPackageConfigEdit(JSON.stringify({ allowPackages: ['internal-sdk'] }), 'internal-sdk')
  );
  assert.deepEqual(merged.allowPackages, ['internal-sdk']);
});

test('buildAiCheatQuickFix handles as any and focused .only tests', () => {
  const lineAny = 'const x = raw as any;';
  const fixAny = buildAiCheatQuickFix(lineAny, 'ai-cheat/as-any', 10, 20);
  assert.ok(fixAny);
  assert.equal(
    lineAny.slice(0, fixAny!.edit.startChar) + fixAny!.edit.newText + lineAny.slice(fixAny!.edit.endChar),
    'const x = raw as unknown;'
  );

  const lineOnly = "test.only('works', () => {});";
  const fixOnly = buildAiCheatQuickFix(lineOnly, 'ai-cheat/focused-test', 0, 9);
  assert.ok(fixOnly);
  assert.equal(
    lineOnly.slice(0, fixOnly!.edit.startChar) + fixOnly!.edit.newText + lineOnly.slice(fixOnly!.edit.endChar),
    "test('works', () => {});"
  );
});

test('buildAgentFixPrompt formats concise file findings for coding agents', () => {
  const prompt = buildAgentFixPrompt('src/app.ts', 'const k = "sk-123";\neval(x);\n', [
    { line: 1, endLine: 1, ruleId: 'unsafe/eval', severity: 1, message: 'Avoid eval()' },
  ]);
  assert.ok(prompt.includes('`src/app.ts`'));
  assert.ok(prompt.includes('[ERROR | unsafe/eval] (L2): Avoid eval()'));
  assert.ok(prompt.includes('`eval(x);`'));
});

