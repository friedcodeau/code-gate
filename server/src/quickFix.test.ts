import test from 'node:test';
import * as assert from 'node:assert/strict';
import { buildSecretQuickFixEdit, inferEnvVarName } from './quickFix';

function applyEdit(line: string, startChar: number, endChar: number): string {
  const edit = buildSecretQuickFixEdit(line, startChar, endChar);
  return line.slice(0, edit.startChar) + edit.newText + line.slice(edit.endChar);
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
