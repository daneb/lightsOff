import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decideSplit, lineage, splitRows } from '../web/src/split.ts';
import { statusTone } from '../web/src/cancel.ts';

const T = { timeout: 10_000 };
const workTsx = readFileSync(new URL('../web/src/views/Work.tsx', import.meta.url), 'utf8');
const recorder = () => {
  const calls: unknown[][] = [];
  const post = async (path: string, body?: unknown) => { calls.push([path, body]); return {}; };
  return { calls, post };
};
const works = {
  P: { id: 'P', title: 'Parent', status: 'split' },
  C1: { id: 'C1', title: 'Child one', status: 'queued' },
  C2: { id: 'C2', title: 'Child two', status: 'done' },
  D1: { id: 'D1', title: 'Dep one', status: 'done' },
  D2: { id: 'D2', title: 'Dep two', status: 'running' },
};

test('AC1: splitRows maps dependsOn keys to titles in input order', T, () => {
  const items = [{ key: 'a', title: 'A', request: 'ra', dependsOn: [] }, { key: 'b', title: 'B', request: 'rb', dependsOn: ['a'] }];
  assert.deepEqual(splitRows(items), [
    { key: 'a', title: 'A', request: 'ra', buildsOn: [] },
    { key: 'b', title: 'B', request: 'rb', buildsOn: ['A'] },
  ]);
});

test('AC2: splitRows skips an unknown dependsOn key', T, () => {
  const items = [{ key: 'a', title: 'A', request: 'ra', dependsOn: [] }, { key: 'b', title: 'B', request: 'rb', dependsOn: ['zzz', 'a'] }];
  assert.deepEqual(splitRows(items)[1].buildsOn, ['A']);
});

test('AC3: splitRows on an empty list returns []', T, () => {
  assert.deepEqual(splitRows([]), []);
});

test('AC4: decideSplit approve posts once to approve-split', T, async () => {
  const { calls, post } = recorder();
  const result = await decideSplit(post, 'W1', true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/work/W1/approve-split');
  assert.deepEqual(result, { ok: true });
});

test('AC5: decideSplit decline posts once to decline-split', T, async () => {
  const { calls, post } = recorder();
  const result = await decideSplit(post, 'W1', false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/work/W1/decline-split');
  assert.deepEqual(result, { ok: true });
});

test('AC6: decideSplit resolves to an error result when post rejects (409)', T, async () => {
  const post = async () => { throw new Error('no split awaiting decision'); };
  assert.deepEqual(await decideSplit(post, 'W1', true), { ok: false, error: 'no split awaiting decision' });
});

test('AC7: lineage resolves the parent', T, () => {
  assert.deepEqual(lineage({ id: 'X', parentId: 'P' }, works).parent, { id: 'P', title: 'Parent' });
});

test('AC8: lineage lists children in children order with statuses', T, () => {
  const work = { id: 'X', children: [{ key: 'b', workId: 'C2' }, { key: 'a', workId: 'C1' }] };
  assert.deepEqual(lineage(work, works).children, [
    { id: 'C2', title: 'Child two', status: 'done' },
    { id: 'C1', title: 'Child one', status: 'queued' },
  ]);
});

test('AC9: lineage waitingOn lists only not-yet-done dependencies', T, () => {
  const work = { id: 'X', status: 'blocked', dependsOn: ['D1', 'D2'] };
  assert.deepEqual(lineage(work, works).waitingOn, [{ id: 'D2', title: 'Dep two', status: 'running' }]);
});

test('AC10: lineage skips ids missing from works', T, () => {
  const work = { id: 'X', status: 'blocked', parentId: 'nope', children: [{ key: 'm', workId: 'gone' }, { key: 'a', workId: 'C1' }], dependsOn: ['missing', 'D2'] };
  const l = lineage(work, works);
  assert.equal(l.parent, undefined);
  assert.deepEqual(l.children, [{ id: 'C1', title: 'Child one', status: 'queued' }]);
  assert.deepEqual(l.waitingOn, [{ id: 'D2', title: 'Dep two', status: 'running' }]);
});

test('AC11: lineage for a work with no lineage', T, () => {
  assert.deepEqual(lineage({ id: 'X' }, works), { parent: undefined, children: [], waitingOn: [] });
});

test('AC12: statusTone maps split statuses', T, () => {
  assert.deepEqual(['split-proposed', 'splitting', 'split'].map((s) => statusTone(s)), ['amber', 'sky', 'violet']);
});

test('AC13: statusTone leaves existing tones unchanged', T, () => {
  assert.deepEqual(
    ['blocked', 'running', 'done', 'queued', 'interviewing', 'nonsense'].map((s) => statusTone(s)),
    ['red', 'cyan', 'green', 'sky', 'violet', 'muted'],
  );
});

test('AC14: Work.tsx renders a Proposed split panel with details and decision buttons', T, () => {
  assert.match(workTsx, /from '\.\.\/split(\.ts)?'/);
  assert.match(workTsx, /split-proposed/);
  assert.match(workTsx, /Proposed split/);
  assert.match(workTsx, /splitRows\(/);
  assert.match(workTsx, /builds on/);
  assert.match(workTsx, /<details/);
  assert.match(workTsx, /Approve split/);
  assert.match(workTsx, />\s*Decline\s*</);
});

test('AC15: Work.tsx uses decideSplit and shows its error', T, () => {
  assert.match(workTsx, /decideSplit\(/);
  assert.match(workTsx, /\.error/);
});

test('AC16: Work.tsx renders a Split lineage panel with links and Waiting on', T, () => {
  assert.match(workTsx, /lineage\(/);
  assert.match(workTsx, /title="Split"/);
  assert.match(workTsx, /Waiting on/);
  assert.match(workTsx, /go\(`work\/\$\{/);
});

test('AC17: Work.tsx shows the splitting-in-progress text', T, () => {
  assert.match(workTsx, /splitting/);
  assert.match(workTsx, /The Architect is proposing a split…/);
});

test('AC18: Work.tsx keeps existing panels and the From issue input', T, () => {
  assert.match(workTsx, /From issue/);
  assert.match(workTsx, /Supervisor assessment/);
  assert.match(workTsx, /title="Plan"/);
  assert.match(workTsx, /title="Runs"/);
  assert.match(workTsx, /Approve plan & dispatch/);
});
