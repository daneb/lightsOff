import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pipeline from '../src/agents/pipeline.ts';
import { inlineCode, oneLine } from '../src/agents/markdown.ts';

const T = { timeout: 10_000 };
const reportTask = (wrong: string[], written: string[]): string => pipeline.reportTask(wrong, written);
const old = (text: string) => text.replace(/[^\S\r\n]*[\r\n]\s*/g, ' ');

test('reportTask text is unchanged for ordinary names', T, () => {
  assert.equal(
    reportTask(['test/a.test.ts'], ['test/b.test.ts']),
    "Your report's `testsAdded` names files you did not write: `test/a.test.ts`. The test files you wrote are: `test/b.test.ts`. Return the report again with every `testsAdded` entry pointing at one of the files you wrote. Don't change what any test checks.",
  );
});

test('reportTask joins several names with a comma', T, () => {
  assert.ok(reportTask(['a.ts', 'b.ts'], ['c.ts']).includes('`a.ts`, `b.ts`'));
});

test('reportTask says (none) when no files were written', T, () => {
  assert.ok(reportTask(['test/a.test.ts'], []).includes('The test files you wrote are: (none). '));
});

test('reportTask wraps a wrong name with a backtick via inlineCode', T, () => {
  assert.ok(reportTask(['a`b.ts'], ['c.ts']).includes('``a`b.ts``'));
});

test('reportTask wraps a written name with a backtick via inlineCode', T, () => {
  assert.ok(reportTask(['c.ts'], ['a`b.ts']).includes('``a`b.ts``'));
});

test('reportTask keeps a wrong name with a line break on one line', T, () => {
  const out = reportTask(['a\nb.ts'], ['c.ts']);
  assert.ok(out.includes('`a b.ts`'));
  assert.ok(!/[\r\n]/.test(out));
});

test('reportTask keeps a written name with CRLF on one line', T, () => {
  const out = reportTask(['c.ts'], ['x\r\ny.ts']);
  assert.ok(out.includes(inlineCode('x\r\ny.ts')));
  assert.ok(!/[\r\n]/.test(out));
});

test('reportTask has no line break when both lists hold awkward names', T, () => {
  const out = reportTask(['a\nb`c.ts'], ['x\r\ny`.ts']);
  assert.ok(out.includes(inlineCode('a\nb`c.ts')));
  assert.ok(out.includes(inlineCode('x\r\ny`.ts')));
  assert.ok(!/[\r\n]/.test(out));
});

test('oneLine returns 100,000 spaces between letters unchanged in under a second', T, () => {
  const text = 'a' + ' '.repeat(100_000) + 'b';
  const start = performance.now();
  const out = oneLine(text);
  const elapsed = performance.now() - start;
  assert.equal(out, text);
  assert.ok(elapsed < 1000, `took ${elapsed} ms`);
});

test('oneLine turns runs with a line break into one space and leaves others', T, () => {
  assert.equal(oneLine('a b'), 'a b');
  assert.equal(oneLine('a\t \tb'), 'a\t \tb');
  assert.equal(oneLine('a\nb'), 'a b');
  assert.equal(oneLine('a \t\n\t b'), 'a b');
  assert.equal(oneLine('a\rb'), 'a b');
  assert.equal(oneLine('a\r\nb'), 'a b');
  assert.equal(oneLine('a\r\n\r\n  b'), 'a b');
  assert.equal(oneLine('\n'), ' ');
  assert.equal(oneLine(' \n '), ' ');
  assert.equal(oneLine('\na\n'), ' a ');
  assert.equal(oneLine(''), '');
  assert.equal(oneLine('a  b\nc\t\td'), 'a  b c\t\td');
});

test('oneLine matches the old implementation on mixed white space', T, () => {
  const text = ' \t a\r \n\tb  c\t\r\r\n d \n e \f\v ';
  assert.equal(oneLine(text), old(text));
});
