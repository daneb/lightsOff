import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { Projector } from '../src/core/projections.ts';

const T = { timeout: 10_000 };
const PR = 'https://github.com/o/r/pull/7';
const ev = (seq: number, type: string, payload: Record<string, unknown>) =>
  ({ seq, ts: `2026-01-01T00:00:0${seq}.000Z`, stream: 'run:r1', type, actor: 'factory', payload }) as unknown as LedgerEvent;
const started = ev(1, 'run.started', { workId: 'w1', repoId: 'repo', track: 'B', traceId: 't', stages: ['developer'] });
const decided = (auto: boolean, reasons: string[]) => ev(2, 'integration.merge-decision', { auto, reasons, prUrl: PR });
const awaiting = ev(3, 'integration.awaiting-ci', { prUrl: PR, headSha: 'abc123' });
const run = (events: LedgerEvent[]) => new Projector().applyAll(events).state.runs.r1!;

test('AC3a: a run with no merge events has an undefined merge field', T, () => {
  const r = run([started, ev(2, 'run.completed', { status: 'completed' })]);
  assert.equal(r.merge, undefined);
});

test('AC3b: a merge-decision event projects merge as decided with auto, reasons and prUrl and no detail', T, () => {
  const r = run([started, decided(false, ['touches protected path'])]);
  assert.deepEqual(r.merge, { auto: false, reasons: ['touches protected path'], status: 'decided', prUrl: PR });
});

test('AC3c: awaiting-ci after a decision sets status awaiting-ci and keeps the decision fields', T, () => {
  const r = run([started, decided(true, []), awaiting]);
  assert.equal(r.merge?.status, 'awaiting-ci');
  assert.equal(r.merge?.auto, true);
  assert.deepEqual(r.merge?.reasons, []);
  assert.equal(r.merge?.prUrl, PR);
});

test('AC3d: integration.merged after awaiting-ci sets status merged', T, () => {
  const r = run([started, decided(true, []), awaiting, ev(4, 'integration.merged', { prUrl: PR, headSha: 'abc123' })]);
  assert.equal(r.merge?.status, 'merged');
  assert.equal(r.merge?.auto, true);
});

test('AC3e: integration.merge-skipped sets status skipped and records its detail', T, () => {
  const r = run([started, decided(true, []), awaiting, ev(4, 'integration.merge-skipped', { prUrl: PR, headSha: 'abc123', detail: 'CI failed: build' })]);
  assert.equal(r.merge?.status, 'skipped');
  assert.equal(r.merge?.detail, 'CI failed: build');
});
