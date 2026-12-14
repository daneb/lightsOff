import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cancelRun, isCancellable, statusTone } from '../web/src/cancel.ts';

const T = { timeout: 10_000 };
const runTsx = readFileSync(new URL('../web/src/views/Run.tsx', import.meta.url), 'utf8');
const uiTsx = readFileSync(new URL('../web/src/components/ui.tsx', import.meta.url), 'utf8');

test('AC1: isCancellable is true for running', T, () => {
  assert.equal(isCancellable('running'), true);
});

test('AC1: isCancellable is true for awaiting-approval', T, () => {
  assert.equal(isCancellable('awaiting-approval'), true);
});

test('AC2: isCancellable is false for terminal and other statuses', T, () => {
  assert.deepEqual(
    ['cancelled', 'failed', 'halted', 'completed', 'queued', ''].map((s) => isCancellable(s)),
    [false, false, false, false, false, false],
  );
});

test('AC2: isCancellable is false for undefined', T, () => {
  assert.equal(isCancellable(undefined), false);
});

test('AC12: cancelRun posts to /api/runs/X/cancel with the reason and resolves ok', T, async () => {
  const calls: unknown[][] = [];
  const stubPost = async (path: string, body?: unknown) => { calls.push([path, body]); return {}; };
  const result = await cancelRun(stubPost, 'X', 'why');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/runs/X/cancel');
  assert.equal((calls[0][1] as { reason?: string }).reason, 'why');
  assert.deepEqual(result, { ok: true });
});

test('AC6: cancelRun with an empty reason still posts once', T, async () => {
  const calls: unknown[][] = [];
  const stubPost = async (path: string, body?: unknown) => { calls.push([path, body]); return {}; };
  const result = await cancelRun(stubPost, 'run_1', '');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/runs/run_1/cancel');
  assert.ok(!(calls[0][1] as { reason?: string }).reason);
  assert.deepEqual(result, { ok: true });
});

test('AC13/AC10: cancelRun resolves to an error result when post rejects (409)', T, async () => {
  const stubPost = async () => { throw new Error('run is not cancellable'); };
  const result = await cancelRun(stubPost, 'X', 'why');
  assert.deepEqual(result, { ok: false, error: 'run is not cancellable' });
});

test('AC11: cancelRun resolves to an error result on a network failure', T, async () => {
  const stubPost = async () => { throw new Error('Failed to fetch'); };
  const result = await cancelRun(stubPost, 'X', 'why');
  assert.deepEqual(result, { ok: false, error: 'Failed to fetch' });
});

test('AC14: statusTone maps cancelled to red', T, () => {
  assert.equal(statusTone('cancelled'), 'red');
});

test('AC15: statusTone keeps existing tones', T, () => {
  assert.deepEqual(
    ['running', 'completed', 'failed', 'halted', 'awaiting-approval', 'queued', 'interviewing'].map((s) => statusTone(s)),
    ['cyan', 'green', 'red', 'red', 'amber', 'sky', 'violet'],
  );
});

test('AC15: statusTone returns muted for unknown or undefined', T, () => {
  assert.equal(statusTone('nonsense'), 'muted');
  assert.equal(statusTone(undefined), 'muted');
});

test('AC15/AC16: ui.tsx re-uses statusTone from cancel.ts', T, () => {
  assert.match(uiTsx, /from '\.\.\/cancel(\.ts)?'/);
  assert.match(uiTsx, /statusTone/);
});

test('AC3/AC5: Run.tsx uses isCancellable and cancelRun from cancel.ts with window.prompt', T, () => {
  assert.match(runTsx, /from '\.\.\/cancel(\.ts)?'/);
  assert.match(runTsx, /isCancellable\(/);
  assert.match(runTsx, /cancelRun\(/);
  assert.match(runTsx, /window\.prompt\(/);
  assert.match(runTsx, /Cancel run/);
});
