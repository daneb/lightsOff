import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { acceptPackages, canAcceptPackages } from '../web/src/refused-packages.ts';

const T = { timeout: 10_000 };
const runTsx = readFileSync(new URL('../web/src/views/Run.tsx', import.meta.url), 'utf8');
const failedLast = { status: 'failed', runIds: ['r1', 'r2'] };

test('AC5: canAcceptPackages is true for refused packages on the last run of a failed work', T, () => {
  assert.equal(canAcceptPackages({ id: 'r2', packagesRefused: ['x'] }, failedLast), true);
});

test('AC5: canAcceptPackages is false when packagesRefused is undefined', T, () => {
  assert.equal(canAcceptPackages({ id: 'r2' }, failedLast), false);
});

test('AC5: canAcceptPackages is false when packagesRefused is empty', T, () => {
  assert.equal(canAcceptPackages({ id: 'r2', packagesRefused: [] }, failedLast), false);
});

test('AC5: canAcceptPackages is false when a later run exists', T, () => {
  assert.equal(canAcceptPackages({ id: 'r2', packagesRefused: ['x'] }, { status: 'failed', runIds: ['r2', 'r3'] }), false);
});

test('AC5: canAcceptPackages is false when the work is not failed', T, () => {
  assert.equal(canAcceptPackages({ id: 'r2', packagesRefused: ['x'] }, { status: 'running', runIds: ['r1', 'r2'] }), false);
});

test('AC5: canAcceptPackages is false when the work is undefined', T, () => {
  assert.equal(canAcceptPackages({ id: 'r2', packagesRefused: ['x'] }, undefined), false);
});

test('AC6: acceptPackages posts once without a body and returns the new run id', T, async () => {
  const calls: unknown[][] = [];
  const stubPost = async (path: string, body?: unknown) => { calls.push([path, body]); return { runId: 'new1' }; };
  const result = await acceptPackages(stubPost, 'r1');
  assert.deepEqual(calls, [['/api/runs/r1/accept-packages', undefined]]);
  assert.deepEqual(result, { ok: true, runId: 'new1' });
});

test('AC7: acceptPackages returns the error message when the post fails', T, async () => {
  const stubPost = async () => { throw new Error('boom'); };
  const result = await acceptPackages(stubPost, 'r1');
  assert.deepEqual(result, { ok: false, error: 'boom' });
});

test('AC8: Run.tsx wires up the refused packages banner', T, () => {
  assert.match(runTsx, /canAcceptPackages\(/);
  assert.match(runTsx, /packagesRefused/);
  assert.match(runTsx, /Accept packages and run again/);
});
