import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { Projector } from '../src/core/projections.ts';

const T = { timeout: 10_000 };
const ev = (seq: number, run: string, type: string, payload: Record<string, unknown>) =>
  ({ seq, ts: `2026-01-01T00:00:0${seq}.000Z`, stream: `run:${run}`, type, actor: 'factory', payload }) as unknown as LedgerEvent;
const started = (seq: number, run: string) => ev(seq, run, 'run.started', { workId: 'w1', repoId: 'repo', track: 'B', traceId: 't', stages: ['developer'] });
const state = new Projector().applyAll([
  started(1, 'r1'),
  ev(2, 'r1', 'packages.refused', { sliceId: 'S1', findings: ['a', 'b'] }),
  ev(3, 'r1', 'packages.refused', { sliceId: 'S2', findings: ['c'] }),
  started(4, 'r2'),
  ev(5, 'r2', 'run.completed', { status: 'completed' }),
]).state;

test('AC1: a run with packages.refused events collects all findings in order', T, () => {
  assert.deepEqual(state.runs.r1!.packagesRefused, ['a', 'b', 'c']);
});

test('AC1: a run without packages.refused events has packagesRefused undefined', T, () => {
  assert.equal(state.runs.r2!.packagesRefused, undefined);
});
