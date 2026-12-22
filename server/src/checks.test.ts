import test from 'node:test';
import * as assert from 'node:assert/strict';
import {
  scanSecrets,
  scanEntropySecrets,
  scanEval,
  scanCommandInjection,
  scanEmptyCatch,
  scanPlaceholders,
  scanImportSpecifiers,
  findUnknownImports,
  scanRepetition,
  computeChangedLines,
  collectLocalFindings,
  parseLlmFindings,
  uriToPath,
} from './checks';
import {
  parseArgs,
  countFailures,
  formatSarif,
  SARIF_RULES,
  FileResult,
} from './report';

import './diff.test';
import './astChecks.test';
import './quickFix.test';
import './packageInfo.test';
import './llm.test';
import './cli.test';
import './config.test';
import './slopsquat.test';
import './hooks.test';
import './init.test';
import './workspaceAudit.test';

test('scanSecrets matches provider patterns and ignores ordinary strings', () => {
  assert.equal(scanSecrets('const k = "sk-abcdefghijklmnopqrstuvwxyz0123456789";').length, 1);
  assert.equal(scanSecrets('AKIAIOSFODNN7EXAMPLE').length, 1);
  assert.equal(scanSecrets('const greeting = "hello world";').length, 0);
  const f = scanSecrets('x = "sk-abcdefghijklmnopqrstuvwxyz0123456789"');
  assert.ok(f[0].end > f[0].start);
});

test('scanSecrets catches modern provider keys in any quoting context and skips phrases', () => {
  // Synthetic stand-ins. Not real credentials.
  const keys: Array<{ token: string; provider: string }> = [
    { token: 'sk-proj-Ab3xQ9mZ2pL7nR4tY8wC6vH1kSdFgJ5', provider: 'OpenAI key' },
    { token: 'sk-proj-Ab3x_Q9mZ2pL7nR4tY8wC6vH1kSdFgJ5', provider: 'OpenAI key' },
    { token: 'sk-svcacct-Ab3xQ9mZ2pL7nR4tY8wC6vH1kSdFgJ5', provider: 'OpenAI key' },
    { token: 'sk-ant-api03-Ab3xQ9mZ2pL7nR4tY8wC6vH1kSdFgJ5qWe', provider: 'Anthropic key' },
    { token: 'sk_live_51Ab3xQ9mZ2pL7nR4tY8wC', provider: 'Stripe key' },
    { token: 'sk_test_51Ab3xQ9mZ2pL7nR4tY8wC', provider: 'Stripe key' },
    { token: 'rk_live_51Ab3xQ9mZ2pL7nR4tY8wC', provider: 'Stripe key' },
  ];

  for (const { token, provider } of keys) {
    const contexts = [
      token,
      `const greeting = "${token}";`,
      `const stripe = '${token}';`,
      'const apiKey = `' + token + '`;',
      `const apiKey = process.env.OPENAI_API_KEY || "${token}";`,
      `OPENAI_API_KEY=${token}`,
      `{\n  "api_key": "${token}"\n}`,
    ];
    for (const text of contexts) {
      const hits = scanSecrets(text);
      assert.equal(hits.length, 1, `${provider} in ${text}`);
      assert.match(hits[0].message, new RegExp(provider));
    }
    const local = collectLocalFindings(`const greeting = "${token}";\n`, { filePath: 'app.ts' });
    const secrets = local.filter(f => f.code === 'secret');
    assert.equal(secrets.length, 1, provider);
    assert.equal(secrets[0].ruleId, 'secret/pattern');
  }

  assert.equal(scanSecrets('const task = "sk-user-profile-settings-page";').length, 0);
  assert.equal(scanSecrets('const hint = "sk-proj-your-api-key-here";').length, 0);
  assert.equal(scanSecrets('const mode = "sk_live_mode";').length, 0);
  assert.equal(scanSecrets('const sample = "sk_test_placeholderkeyvalue123";').length, 0);
  assert.equal(scanSecrets('const label = "sk-Hello-World-V2-More-Text";').length, 0);
});

test('scanEntropySecrets flags high-entropy credential assignments and skips placeholders/low-entropy', () => {
  assert.equal(
    scanEntropySecrets('const apiToken = "Zk9m2QxP7wLr4Nb8Vt1Yc6Hj3Fs0Dg5A";').length,
    1
  );
  assert.equal(
    scanEntropySecrets('const apiToken = "your-api-token-here-changeme";').length,
    0
  );
  assert.equal(
    scanEntropySecrets('const greeting = "Zk9m2QxP7wLr4Nb8Vt1Yc6Hj3Fs0Dg5A";').length,
    0
  );
  assert.equal(
    scanEntropySecrets('const token = "aaaaaaaaaaaaaaaaaaaaaaaa";').length,
    0
  );
  // SecretStorage / LSP identifier constants are names, not credentials.
  assert.equal(
    scanEntropySecrets("const SECRET_MANAGED_TOKEN = 'aiQualityGate.managedToken';").length,
    0
  );
  assert.equal(
    scanEntropySecrets("const LSP_SET_MANAGED_TOKEN_METHOD = 'aiQualityGate/setManagedToken';").length,
    0
  );
  assert.equal(
    scanEntropySecrets("const SECRET_BYOK_KEY = 'aiQualityGate.apiKey';").length,
    0
  );
});

test('regex fallback scanners ignore comments and match unsafe patterns', () => {
  assert.equal(scanEval('eval(userInput);').length, 1);
  assert.equal(scanEval('const evaluator = 1;').length, 0);
  assert.equal(scanEval('// example: eval(x) is unsafe\nconst x = 1;').length, 0);
  assert.equal(scanEval('/** Matches `eval(...)` calls */\nconst x = 1;').length, 0);
  assert.equal(scanEval('const url = "http://example.com"; eval(x);').length, 1);

  assert.equal(scanCommandInjection('exec(`rm -rf ${dir}`);').length, 1);
  assert.equal(scanCommandInjection('execSync("ls -la");').length, 0);

  assert.equal(scanEmptyCatch('try { risky(); } catch (e) {}').length, 1);
  assert.equal(scanEmptyCatch('try { risky(); } catch (e) { log(e); }').length, 0);
  assert.equal(scanEmptyCatch('/** Matches empty `catch { }` blocks. */\nfunction f() {}').length, 0);
});

test('scanPlaceholders flags AI stub markers and ignores normal errors', () => {
  assert.equal(scanPlaceholders("throw new Error('not implemented');").length, 1);
  assert.equal(scanPlaceholders('// your logic here').length, 1);
  assert.equal(scanPlaceholders('throw new Error("invalid input");').length, 0);
});

test('scanImportSpecifiers and findUnknownImports handle builtins, relative, and scoped subpaths', () => {
  const refs = scanImportSpecifiers("import { z } from 'zod';\nconst fs = require('fs');");
  assert.equal(refs.length, 2);
  assert.equal(refs[0].specifier, 'zod');
  assert.equal(refs[1].specifier, 'fs');

  assert.equal(findUnknownImports("import { z } from 'zod';", new Set(['zod'])).length, 0);
  assert.equal(findUnknownImports("import { z } from 'zod-super-validate';", new Set(['zod'])).length, 1);
  assert.equal(
    findUnknownImports("import fs from 'fs';\nimport fsp from 'node:fs/promises';", new Set()).length,
    0
  );
  assert.equal(findUnknownImports("import { helper } from './local-helper';", new Set()).length, 0);
  assert.equal(
    findUnknownImports("import { z } from '@scope/pkg/sub';", new Set(['@scope/pkg'])).length,
    0
  );
});

test('scanRepetition detects identical repeated meaningful lines and ignores trivial braces', () => {
  assert.equal(scanRepetition('a\nfoo();\nfoo();\nfoo();\nb').length, 1);
  const f = scanRepetition('foo();\nfoo();\nfoo();\nfoo();');
  assert.equal(f.length, 1);
  assert.equal(f[0].startLine, 0);
  assert.equal(f[0].endLine, 3);
  assert.equal(scanRepetition('foo();\nfoo();').length, 0);
  assert.equal(scanRepetition('\n\n\n\n').length, 0);
  assert.equal(scanRepetition('      }\n    }\n  }').length, 0);
  assert.equal(scanRepetition('    },\n    },\n    },').length, 0);
  assert.equal(scanRepetition('  foo();\n    foo();\n      foo();').length, 0);
  assert.equal(scanRepetition('    total += 1;\n    total += 1;\n    total += 1;').length, 1);
});

test('computeChangedLines re-export works cleanly', () => {
  const changed = computeChangedLines('a\nb\nc', 'a\nNEW\nb\nc');
  assert.equal(changed.has(1), true);
  assert.equal(changed.size, 1);
  assert.equal(computeChangedLines('a\nb', 'a\nb').size, 0);
});

test('parseLlmFindings validates, unwraps, clamps, and handles malformed responses', () => {
  const json = JSON.stringify([
    { severity: 1, line: 5, endLine: 7, message: 'bug here' },
    { severity: 2, line: 3, message: 'warning' },
  ]);
  const f = parseLlmFindings(json, 20);
  assert.equal(f.length, 2);
  assert.equal(f[0].startLine, 4);
  assert.equal(f[0].endLine, 6);
  assert.equal(f[1].endLine, f[1].startLine);
  assert.ok(f[0].message.startsWith('[LLM Analysis]'));

  const fenced = '```json\n[{"severity":2,"line":1,"message":"test"}]\n```';
  assert.equal(parseLlmFindings(fenced, 10).length, 1);

  const outOfRange = JSON.stringify([{ severity: 1, line: 999, endLine: 1000, message: 'far away' }]);
  const clamped = parseLlmFindings(outOfRange, 10);
  assert.equal(clamped[0].startLine, 9);
  assert.equal(clamped[0].endLine, 9);

  assert.equal(parseLlmFindings('not json at all', 10).length, 0);
  assert.equal(parseLlmFindings('{"object": true}', 10).length, 0);
  assert.equal(
    parseLlmFindings('{"findings":[{"severity":2,"line":1,"message":"wrapped"}]}', 10).length,
    1
  );

  const mixed = JSON.stringify([
    { severity: 1, line: 1, message: 'valid' },
    { severity: 1, line: 1 },
    'not an object',
    null,
  ]);
  assert.equal(parseLlmFindings(mixed, 10).length, 1);
  assert.equal(parseLlmFindings('[]', 10).length, 0);

  const badSev = JSON.stringify([{ severity: 99, line: 1, message: 'bad' }]);
  assert.equal(parseLlmFindings(badSev, 10)[0].severity, 2);
});

test('uriToPath converts file URIs and rejects non-file URIs', () => {
  assert.equal(uriToPath('file:///Users/me/project/src/app.ts'), '/Users/me/project/src/app.ts');
  assert.equal(uriToPath('file:///Users/me/a%20b/app.ts'), '/Users/me/a b/app.ts');
  assert.equal(uriToPath('untitled:Untitled-1'), undefined);
  assert.equal(uriToPath('file:///C:/Users/me/app.ts'), 'C:/Users/me/app.ts');
});

test('collectLocalFindings combines local checks cleanly', () => {
  const text = 'line one\nline two\nconst k = "sk-abcdefghijklmnopqrstuvwxyz0123456789";';
  const f = collectLocalFindings(text);
  const secret = f.find(x => x.code === 'secret');
  assert.ok(secret);
  assert.equal(secret.startLine, 2);
  assert.equal(secret.severity, 1);

  const rep = collectLocalFindings('foo();\nfoo();\nfoo();');
  assert.equal(rep.length, 1);
  assert.equal(rep[0].code, 'repetition');
  assert.equal(rep[0].severity, 2);

  assert.equal(collectLocalFindings('const x = 1;').length, 0);
  assert.equal(collectLocalFindings("import { z } from 'zod';").length, 0);
  assert.equal(
    collectLocalFindings("import { z } from 'zod';", { knownPackages: new Set() }).length,
    1
  );
});

test('parseArgs, countFailures, and formatSarif work as expected', () => {
  const o = parseArgs(['--base', 'origin/main', '--format', 'json', '--llm', 'src/a.ts']);
  assert.equal(o.base, 'origin/main');
  assert.equal(o.format, 'json');
  assert.equal(o.llm, true);
  assert.deepEqual(o.files, ['src/a.ts']);
  assert.equal(parseArgs([]).failOn, 'error');
  assert.throws(() => parseArgs(['--format', 'xml']));
  assert.throws(() => parseArgs(['--bogus']));

  const results: FileResult[] = [
    {
      file: 'a.ts',
      findings: [
        { severity: 1, startLine: 0, startChar: 0, endLine: 0, endChar: 1, message: 'e', code: 'secret' },
        { severity: 2, startLine: 1, startChar: 0, endLine: 1, endChar: 1, message: 'w', code: 'repetition' },
        { severity: 3, startLine: 2, startChar: 0, endLine: 2, endChar: 1, message: 'i', code: 'llm' },
      ],
    },
  ];
  assert.equal(countFailures(results, 'error'), 1);
  assert.equal(countFailures(results, 'warning'), 2);
  assert.equal(countFailures(results, 'info'), 3);
  assert.equal(countFailures(results, 'never'), 0);

  const sarifResults: FileResult[] = [
    {
      file: 'src/app.ts',
      findings: [
        { severity: 1, startLine: 4, startChar: 2, endLine: 4, endChar: 9, message: 'boom', code: 'secret' },
      ],
    },
  ];
  const sarif = JSON.parse(formatSarif(sarifResults));
  assert.equal(sarif.version, '2.1.0');
  assert.deepEqual(sarif.runs[0].tool.driver.rules, SARIF_RULES);
  const r = sarif.runs[0].results[0];
  assert.equal(r.level, 'error');
  assert.equal(r.ruleId, 'ai-quality-gate/secret');
  assert.equal(r.locations[0].physicalLocation.region.startLine, 5);
});
