import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { Projector } from '../src/core/projections.ts';
const T = { timeout: 10_000 };
const ts = (seq: number) => `2026-01-01T00:00:${String(seq).padStart(2, '0')}Z`;
const ev = (seq: number, stream: string, type: string, payload: Record<string, unknown>): LedgerEvent =>
  ({ seq, id: `e${seq}`, ts: ts(seq), stream, type, actor: 'factory', payload, payloadHash: '', prevHash: '', hash: '' });
const FA = { kind: 'false-alarm', note: 'benign', runId: 'r1', tripSeq: 4, tripwireId: 'shell-denied' };
const FIX = { kind: 'manual-fix', note: 'patched', runId: 'r1', workId: 'w1' };
const OTHER_RUN = { kind: 'other', note: 'elsewhere', runId: 'r2' };
const PLAIN = { kind: 'plan-override', note: 'no refs' };
const EVENTS: LedgerEvent[] = [
  ev(1, 'run:r1', 'run.started', { workId: 'w1', repoId: 'textkit', track: 'S', traceId: 't', stages: [] }),
  ev(2, 'run:r2', 'run.started', { workId: 'w1', repoId: 'textkit', track: 'S', traceId: 't', stages: [] }),
  ev(3, 'run:r1', 'stage.started', { stageId: 's1', role: 'developer', sliceId: null }),
  ev(4, 'run:r1', 'tripwire.tripped', { stageId: 's1', role: 'developer', id: 'shell-denied', severity: 'high', message: 'a' }),
  ev(5, 'run:r1', 'tripwire.tripped', { stageId: 's1', role: 'developer', id: 'path-denied', severity: 'high', message: 'b' }),
  ev(6, 'factory', 'operator.intervention', FA),
  ev(7, 'factory', 'operator.intervention', FIX),
  ev(8, 'factory', 'operator.intervention', OTHER_RUN),
  ev(9, 'factory', 'operator.intervention', PLAIN),
];
const state = () => new Projector().applyAll(EVENTS).state;
test('AC15: state.interventions holds one entry per event with seq, ts and payload in ledger order, also live', T, () => {
  const live = new Projector();
  for (const e of EVENTS) live.apply(e);
  const expected = [{ seq: 6, ts: ts(6), payload: FA }, { seq: 7, ts: ts(7), payload: FIX }, { seq: 8, ts: ts(8), payload: OTHER_RUN }, { seq: 9, ts: ts(9), payload: PLAIN }];
  assert.deepEqual(state().interventions, expected);
  assert.deepEqual(live.state.interventions, expected);
});
test('AC16: each run lists exactly the seqs of interventions naming it', T, () => {
  assert.deepEqual(state().runs.r1!.interventions, [6, 7]);
  assert.deepEqual(state().runs.r2!.interventions, [8]);
});
test('AC17: run and stage trips carry their seq and only the marked trip is a false alarm', T, () => {
  const r1 = state().runs.r1!;
  const flags = (trips: { seq?: number; falseAlarm?: boolean }[]) => trips.map((t) => [t.seq, t.falseAlarm === true]);
  assert.deepEqual(flags(r1.trips), [[4, true], [5, false]]);
  assert.deepEqual(flags(r1.stages[0]!.trips), [[4, true], [5, false]]);
});
