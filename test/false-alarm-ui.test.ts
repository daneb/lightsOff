import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canMarkFalseAlarm, markFalseAlarm } from '../web/src/false-alarm.ts';

const T = { timeout: 10_000 };
const runTsx = readFileSync(new URL('../web/src/views/Run.tsx', import.meta.url), 'utf8');
const recorder = () => {
  const calls: unknown[][] = [];
  const post = async (path: string, body?: unknown) => { calls.push([path, body]); return {}; };
  return { calls, post };
};

test('AC18: canMarkFalseAlarm is true for a trip that has not been marked', T, () => {
  assert.equal(canMarkFalseAlarm({ seq: 4 }), true);
});

test('AC21: canMarkFalseAlarm is false for a trip with falseAlarm: true', T, () => {
  assert.equal(canMarkFalseAlarm({ seq: 4, falseAlarm: true }), false);
});

test('AC19: markFalseAlarm posts a false-alarm intervention with runId, tripSeq and note', T, async () => {
  const { calls, post } = recorder();
  const result = await markFalseAlarm(post, 'r1', 4, 'benign');
  assert.deepEqual(calls, [['/api/interventions', { kind: 'false-alarm', runId: 'r1', tripSeq: 4, note: 'benign' }]]);
  assert.deepEqual(result, { ok: true });
});

test('AC20: markFalseAlarm posts nothing when the note prompt is cancelled', T, async () => {
  const { calls, post } = recorder();
  const result = await markFalseAlarm(post, 'r1', 4, null);
  assert.equal(calls.length, 0);
  assert.equal(result.ok, false);
});

test('AC20: markFalseAlarm posts nothing when the note is empty or blank', T, async () => {
  const { calls, post } = recorder();
  const empty = await markFalseAlarm(post, 'r1', 4, '');
  const blank = await markFalseAlarm(post, 'r1', 4, '   ');
  assert.equal(calls.length, 0);
  assert.deepEqual([empty.ok, blank.ok], [false, false]);
});

test('AC22: markFalseAlarm resolves to an error result when the server rejects (409)', T, async () => {
  const post = async () => { throw new Error('trip already marked as a false alarm'); };
  assert.deepEqual(await markFalseAlarm(post, 'r1', 4, 'benign'), { ok: false, error: 'trip already marked as a false alarm' });
});

test('AC22: markFalseAlarm resolves to an error result when the server rejects (400)', T, async () => {
  const post = async () => { throw new Error('unknown run r1'); };
  assert.deepEqual(await markFalseAlarm(post, 'r1', 4, 'benign'), { ok: false, error: 'unknown run r1' });
});

test('AC18/AC21: Run.tsx renders a False alarm button gated by canMarkFalseAlarm and the marked text otherwise', T, () => {
  assert.match(runTsx, /from '\.\.\/false-alarm(\.ts)?'/);
  assert.match(runTsx, /canMarkFalseAlarm\(/);
  assert.match(runTsx, />\s*False alarm\s*</);
  assert.match(runTsx, /marked as a false alarm/);
});

test('AC19/AC20/AC22: Run.tsx prompts for a note, calls markFalseAlarm and shows its error', T, () => {
  assert.match(runTsx, /markFalseAlarm\(/);
  assert.match(runTsx, /window\.prompt\(/);
  assert.match(runTsx, /\.error/);
});
