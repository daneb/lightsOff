import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { Projector } from '../src/core/projections.ts';

const T = { timeout: 10_000 };

const ev = (seq: number, type: string, payload: Record<string, unknown>): LedgerEvent => ({
  seq, id: `e${seq}`, ts: `2026-01-01T00:00:0${seq}.000Z`, stream: 'run:r1', type, actor: 'factory', payload, payloadHash: '', prevHash: '', hash: `h${seq}`,
});

const started = ev(1, 'run.started', { workId: 'w1', title: 't', repoId: 'repo', track: 'standard', traceId: 'tr', stages: [] });
const abandoned = ev(2, 'run.abandoned', { reason: 'factory restarted during run' });
const superseded = ev(3, 'run.superseded', { byRunId: 'r2' });

test('projection records the abandon reason of an abandoned run', T, () => {
  const run = new Projector().applyAll([started, abandoned]).state.runs.r1;
  assert.equal(run.abandonReason, 'factory restarted during run');
});

test('projection records the run that superseded an abandoned run', T, () => {
  const run = new Projector().applyAll([started, abandoned, superseded]).state.runs.r1;
  assert.equal(run.supersededBy, 'r2');
});

test('projection leaves abandonReason and supersededBy unset for a normal run', T, () => {
  const run = new Projector().applyAll([started, ev(2, 'run.completed', { status: 'completed' })]).state.runs.r1;
  assert.equal(run.abandonReason, undefined);
  assert.equal(run.supersededBy, undefined);
});
