import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testCorrections, correctionNotice } from '../src/agents/test-corrections.ts';
import { closingLines } from '../src/agents/issues.ts';
import { inlineCode } from '../src/agents/markdown.ts';
import type { IssueLink } from '../src/safety/merge-policy.ts';

const T = { timeout: 10_000 };
const done = (sliceId: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'slice.completed', payload: { sliceId, ...extra } });

const HEAD = [
  '> [!WARNING]',
  "> **Tests were changed after the developer reported a problem with them.** Check that every acceptance criterion is met. Merging this doesn't close any issue.",
];

test('testCorrections of no events is empty', T, () => {
  assert.deepEqual(testCorrections([]), []);
});

test('testCorrections returns the answer of a slice.completed with a testCorrection', T, () => {
  assert.deepEqual(testCorrections([done('S1', { testCorrection: ['x'] })]), [{ sliceId: 'S1', answer: ['x'] }]);
});

test('testCorrections counts an empty testCorrection list', T, () => {
  assert.deepEqual(testCorrections([done('S1', { testCorrection: [] })]), [{ sliceId: 'S1', answer: [] }]);
});

test('testCorrections skips a slice.completed without testCorrection', T, () => {
  assert.deepEqual(testCorrections([done('S1')]), []);
});

test('testCorrections uses only the latest slice.completed of a slice', T, () => {
  const events = [done('S1', { testCorrection: ['x'] }), done('S1')];

  assert.deepEqual(testCorrections(events), []);
});

test('testCorrections ignores other event types', T, () => {
  const events = [{ type: 'slice.test-objection', payload: { sliceId: 'S1', testCorrection: ['x'] } }];

  assert.deepEqual(testCorrections(events), []);
});

test('correctionNotice of no corrections is empty', T, () => {
  assert.equal(correctionNotice([]), '');
});

test('correctionNotice for one slice and one answer is the verbatim warning', T, () => {
  const notice = correctionNotice([{ sliceId: 'S1', answer: ['Removed the README check.'] }]);

  assert.equal(notice, [
    ...HEAD, '>', "> The test engineer's answer for slice `S1`:", '>', '> - `Removed the README check.`',
  ].join('\n'));
});

test('correctionNotice adds one line per answer and leaves out blank answers', T, () => {
  const notice = correctionNotice([{ sliceId: 'S1', answer: ['a', '  ', 'b'] }]);

  assert.equal(notice, [...HEAD, '>', "> The test engineer's answer for slice `S1`:", '>', '> - `a`', '> - `b`'].join('\n'));
});

test('correctionNotice shows (none) when no answer is left', T, () => {
  const notice = correctionNotice([{ sliceId: 'S1', answer: ['', ' '] }]);

  assert.equal(notice, [...HEAD, '>', "> The test engineer's answer for slice `S1`:", '>', '> - (none)'].join('\n'));
});

test('correctionNotice shows (none) for an empty answer list', T, () => {
  const notice = correctionNotice([{ sliceId: 'S1', answer: [] }]);

  assert.ok(notice.endsWith('>\n> - (none)'));
});

test('correctionNotice repeats the answer block for each further slice', T, () => {
  const notice = correctionNotice([{ sliceId: 'S1', answer: ['a'] }, { sliceId: 'S2', answer: [] }]);

  assert.equal(notice, [
    ...HEAD,
    '>', "> The test engineer's answer for slice `S1`:", '>', '> - `a`',
    '>', "> The test engineer's answer for slice `S2`:", '>', '> - (none)',
  ].join('\n'));
});

test('correctionNotice renders agent text as inline code so it cannot mention or close', T, () => {
  const answer = 'Ping @someone; Closes acme/textkit#1 with `code`';

  const notice = correctionNotice([{ sliceId: 'S@x', answer: [answer] }]);

  assert.ok(notice.includes(`> - ${inlineCode(answer)}`));
  assert.ok(notice.includes(`for slice ${inlineCode('S@x')}:`));
});

const issue: IssueLink = {
  repo: 'acme/textkit', number: 12, url: 'https://github.com/acme/textkit/issues/12',
  authorAssociation: 'OWNER', injection: [],
};

test('closingLines with Refs refers to the issue instead of closing it', T, () => {
  assert.deepEqual(closingLines('Closes #5', issue, 'Refs'), ['Refs acme/textkit#12']);
});

test('closingLines with Refs uses Refs for every Closes line of a written request', T, () => {
  assert.deepEqual(closingLines('Closes #3, #4', undefined, 'Refs'), ['Refs #3', 'Refs #4']);
});

test('closingLines reads only Closes lines, not Refs lines, from the request', T, () => {
  assert.deepEqual(closingLines('Refs #7\nCloses #8', undefined, 'Refs'), ['Refs #8']);
});

test('closingLines without a word still uses Closes', T, () => {
  assert.deepEqual(closingLines('Closes #3', issue), ['Closes acme/textkit#12']);
});
