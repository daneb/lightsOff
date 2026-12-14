import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Projector } from '../src/core/projections.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';

let seq = 0;
const ev = (type: string, ts: string, payload: Record<string, unknown> = {}): LedgerEvent => {
  seq++;
  return { seq, id: `e${seq}`, ts, stream: 'run:r1', type, actor: 'factory', payload, payloadHash: '', prevHash: '', hash: `h${seq}` };
};
const T0 = '2026-01-01T00:00:00.000Z';
const started = () => ev('run.started', T0, { workId: 'w1', repoId: 'repo', track: 'B', traceId: 't', stages: [] });
const stageStart = (stageId: string, role: string, sliceId: string | null) => ev('stage.started', T0, { stageId, role, sliceId });
const stageDone = (stageId: string, lines: number) => ev('stage.completed', T0, { stageId, diff: { files: 1, lines } });
const stageFail = (stageId: string, lines: number) => ev('stage.failed', T0, { stageId, error: 'x', diff: { files: 1, lines } });
const build = (events: LedgerEvent[]) => new Projector().applyAll(events).state.runs.r1 as unknown as Record<string, unknown>;

test('AC1: durationMs is run.completed ts minus run.started ts for a completed run', () => {
  const r = build([started(), ev('run.completed', '2026-01-01T00:12:05.000Z', { status: 'completed' })]);
  assert.equal(r.durationMs, 725000);
});

test('AC1: durationMs is set for a failed run', () => {
  const r = build([started(), ev('run.completed', '2026-01-01T00:00:45.000Z', { status: 'failed' })]);
  assert.equal(r.durationMs, 45000);
});

test('AC1: durationMs is set for a halted run', () => {
  const r = build([started(), ev('run.completed', '2026-01-01T01:02:05.000Z', { status: 'halted' })]);
  assert.equal(r.durationMs, 3725000);
});

test('AC1: durationMs is set for a usage-limited run', () => {
  const r = build([started(), ev('run.completed', '2026-01-01T00:00:01.500Z', { status: 'usage-limited' })]);
  assert.equal(r.durationMs, 1500);
});

test('AC2: durationMs is undefined for a running run', () => {
  const r = build([started(), stageStart('s1', 'developer', 'S1')]);
  assert.equal(r.durationMs, undefined);
});

test('AC2: durationMs is undefined for a run awaiting approval', () => {
  const r = build([started(), ev('run.awaiting-approval', '2026-01-01T00:05:00.000Z')]);
  assert.equal(r.durationMs, undefined);
});

test('AC3: changedLines counts only the latest completed developer stage per slice', () => {
  const r = build([
    started(),
    stageStart('d1', 'developer', 'S1'), stageDone('d1', 40),
    stageStart('d2', 'developer', 'S1'), stageDone('d2', 55),
    stageStart('d3', 'developer', 'S2'), stageDone('d3', 10),
  ]);
  assert.equal(r.changedLines, 65);
});

test('AC4: failed, running and non-developer stages do not count toward changedLines', () => {
  const r = build([
    started(),
    stageStart('d1', 'developer', 'S1'), stageFail('d1', 30),
    stageStart('d2', 'developer', 'S2'),
    stageStart('t1', 'test-engineer', 'S1'), stageDone('t1', 20),
    stageStart('a1', 'auditor', null), stageDone('a1', 5),
  ]);
  assert.equal(r.changedLines, 0);
});

test('AC4: a failed developer rerun does not replace the earlier completed developer diff', () => {
  const r = build([
    started(),
    stageStart('d1', 'developer', 'S1'), stageDone('d1', 40),
    stageStart('d2', 'developer', 'S1'), stageFail('d2', 99),
  ]);
  assert.equal(r.changedLines, 40);
});

test('AC4: changedLines is 0 for a run with no stages', () => {
  const r = build([started()]);
  assert.equal(r.changedLines, 0);
});
