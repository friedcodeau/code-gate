import test from 'node:test';
import * as assert from 'node:assert/strict';
import { computeChangedLines } from './diff';

test('computeChangedLines flags only the inserted line', () => {
  const baseline = 'a\nb\nc';
  const current = 'a\nNEW\nb\nc';
  const changed = computeChangedLines(baseline, current);
  assert.equal(changed.size, 1);
  assert.equal(changed.has(1), true);
});

test('computeChangedLines reports nothing for identical text', () => {
  assert.equal(computeChangedLines('a\nb', 'a\nb').size, 0);
});

test('computeChangedLines handles CRLF vs LF without false positives', () => {
  assert.equal(computeChangedLines('a\r\nb\r\nc', 'a\nb\nc').size, 0);
});

test('computeChangedLines ignores indentation-only changes', () => {
  assert.equal(computeChangedLines('const x = 1;\nreturn x;', '  const x = 1;\n  return x;').size, 0);
});

test('computeChangedLines attributes duplicate line insertion to the new copy', () => {
  const baseline = 'a\nfoo();\nb';
  const current = 'foo();\na\nfoo();\nb';
  const changed = computeChangedLines(baseline, current);
  assert.equal(changed.has(0), true);
  assert.equal(changed.has(2), false);
});

test('computeChangedLines returns empty set for pure deletions and skips blank insertions', () => {
  assert.equal(computeChangedLines('a\nb\nc', 'a\nc').size, 0);
  assert.equal(computeChangedLines('a\nb', 'a\n   \n\nb').size, 0);
});

test('computeChangedLines handles huge diffs beyond edit-distance cap without hanging', () => {
  const baseLines = Array.from({ length: 2500 }, (_, i) => `const a${i} = ${i};`).join('\n');
  const currLines = Array.from({ length: 2500 }, (_, i) => `const b${i} = ${i};`).join('\n');
  const changed = computeChangedLines(baseLines, currLines);
  assert.equal(changed.size, 2500);
  assert.equal(changed.has(0), true);
  assert.equal(changed.has(2499), true);
});
