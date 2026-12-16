import test from 'node:test';
import * as assert from 'node:assert/strict';
import { tryParseAst, collectAstFindings, isKnownSpecifier } from './astChecks';
import { collectLocalFindings } from './checks';

test('AST eval check ignores strings, templates, and comments', () => {
  const code = `
    // eval(x) in a line comment
    /* eval(x) in a block comment */
    const s1 = "eval(x)";
    const s2 = \`result of eval(x)\`;
  `;
  const ast = tryParseAst(code, 'sample.ts');
  assert.ok(ast);
  assert.equal(collectAstFindings(ast).length, 0);
});

test('AST eval check flags direct eval, indirect eval, Function(), and new Function()', () => {
  const code = `
    eval(userInput);
    (0, eval)(userInput);
    const fn1 = new Function('return 1');
    const fn2 = Function('return 2');
  `;
  const ast = tryParseAst(code, 'sample.ts');
  assert.ok(ast);
  const findings = collectAstFindings(ast).filter(f => f.code === 'unsafe');
  assert.equal(findings.length, 4);
});

test('AST command injection ignores RegExp.prototype.exec()', () => {
  const code = `
    const re = /foo/;
    const m1 = re.exec(\`abc \${x}\`);
    const m2 = /bar/.exec(\`xyz \${y}\`);
    const m3 = new RegExp('baz').exec(\`123 \${z}\`);
  `;
  const ast = tryParseAst(code, 'sample.ts');
  assert.ok(ast);
  assert.equal(collectAstFindings(ast).length, 0);
});

test('AST command injection flags child_process exec/execSync with interpolation or concatenation', () => {
  const code = `
    import cp from 'node:child_process';
    import { execSync } from 'child_process';
    cp.exec(\`rm -rf \${dir}\`);
    cp.exec('rm -rf ' + dir);
    execSync('ls ' + flag);
    cp.exec('ls ' + '-la');
    execSync('ls -la');
  `;
  const ast = tryParseAst(code, 'sample.ts');
  assert.ok(ast);
  const findings = collectAstFindings(ast).filter(f => f.code === 'unsafe');
  assert.equal(findings.length, 3);
});

test('AST empty catch ignores blocks with comments and flags silent blocks', () => {
  const code = `
    try { a(); } catch (e) {}
    try { b(); } catch { /* intentional */ }
  `;
  const ast = tryParseAst(code, 'sample.ts');
  assert.ok(ast);
  const findings = collectAstFindings(ast).filter(f => f.code === 'unsafe');
  assert.equal(findings.length, 1);
});

test('AST import check flags side-effect, re-export, and dynamic imports while honoring builtins and aliases', () => {
  const code = `
    import 'phantom-side-effect';
    export { x } from 'phantom-reexport';
    import('phantom-dynamic');
    import test from 'node:test';
    import { helper } from '@/utils/helper';
    import { internal } from '#internal/secret';
    import type { Foo } from 'foo';
  `;
  const ast = tryParseAst(code, 'sample.ts');
  assert.ok(ast);
  const findings = collectAstFindings(ast, {
    knownPackages: new Set(['@types/foo']),
    pathAliasPrefixes: ['@/'],
    subpathImports: new Set(['#internal/*']),
  });
  assert.equal(findings.length, 3);
  assert.ok(findings.every(f => f.code === 'import'));
});

test('isKnownSpecifier handles prefix boundary without false negatives', () => {
  assert.equal(isKnownSpecifier('@app/btn', new Set(), ['@app']), true);
  assert.equal(isKnownSpecifier('@app-other/btn', new Set(), ['@app']), false);
});

test('collectLocalFindings deduplicates overlapping pattern and entropy secrets', () => {
  const code = 'const openaiApiKey = "sk-abcdefghijklmnopqrstuvwxyz0123456789";';
  const secrets = collectLocalFindings(code).filter(f => f.code === 'secret');
  assert.equal(secrets.length, 1);
});

test('collectLocalFindings falls back to regex checks when code has syntax errors', () => {
  const broken = 'function broken( { eval(x); try {} catch (e) {}';
  const findings = collectLocalFindings(broken, { filePath: 'broken.ts' });
  assert.equal(findings.filter(f => f.code === 'unsafe').length, 2);
});

test('AST AI-cheat rules flag ts-ignore, bare ts-expect-error, as any, blanket eslint-disable, and skipped/focused tests', () => {
  const code = `
    // @ts-ignore
    const a = 1;
    // @ts-expect-error
    const b = 2;
    // @ts-expect-error intentional mismatch in boundary test
    const okExpected = 3;
    const c = a as any;
    /* eslint-disable */
    // eslint-disable-next-line no-console
    console.log(c);
    it.skip('skipped', () => {});
    test.only('focused', () => {});
    xit('xskipped', () => {});
    fit('ffocused', () => {});
  `;
  const ast = tryParseAst(code, 'sample.ts');
  assert.ok(ast);
  const findings = collectAstFindings(ast, { filePath: 'src/sample.ts' });
  const ruleIds = findings.map(f => f.ruleId);

  assert.equal(ruleIds.filter(r => r === 'ai-cheat/ts-ignore').length, 2);
  assert.equal(ruleIds.filter(r => r === 'ai-cheat/as-any').length, 1);
  assert.equal(ruleIds.filter(r => r === 'ai-cheat/eslint-disable').length, 1);
  assert.equal(ruleIds.filter(r => r === 'ai-cheat/skipped-test').length, 2);
  assert.equal(ruleIds.filter(r => r === 'ai-cheat/focused-test').length, 2);
});

test('AST weak-security rules flag TLS disable, wildcard CORS, dangerouslySetInnerHTML, and dynamic innerHTML', () => {
  const code = `
    const agent = { rejectUnauthorized: false };
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    app.use(cors({ origin: '*' }));
    app.use(cors({ origin: 'https://example.com' }));
    el.innerHTML = userHtml;
    el.innerHTML = '<p>static</p>';
    const view = <div dangerouslySetInnerHTML={{ __html: userHtml }} />;
  `;
  const ast = tryParseAst(code, 'App.tsx');
  assert.ok(ast);
  const findings = collectAstFindings(ast, { filePath: 'src/App.tsx' }).filter(
    f => f.ruleId === 'unsafe/weak-security'
  );
  assert.equal(findings.length, 5);
});

test('AST localhost rule flags hardcoded localhost in app code but skips test and config files', () => {
  const code = 'const endpoint = "http://localhost:3000/api";';
  const ast = tryParseAst(code, 'src/api.ts');
  assert.ok(ast);

  assert.equal(
    collectAstFindings(ast, { filePath: 'src/api.ts' }).filter(f => f.ruleId === 'ai-cheat/localhost').length,
    1
  );
  assert.equal(
    collectAstFindings(ast, { filePath: 'src/api.test.ts' }).filter(f => f.ruleId === 'ai-cheat/localhost').length,
    0
  );
  assert.equal(
    collectAstFindings(ast, { filePath: 'vite.config.ts' }).filter(f => f.ruleId === 'ai-cheat/localhost').length,
    0
  );
});
