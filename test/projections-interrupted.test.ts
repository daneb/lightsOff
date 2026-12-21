import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Projector } from '../src/core/projections.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';

const T = { timeout: 10_000 };
const LIMIT_MSG = "You've hit your 5-hour limit · resets 5:20pm (Africa/Johannesburg)";
const LIMIT = { resetAt: '2026-01-01T15:22:00.000Z', stated: '5:20pm (Africa/Johannesburg)' };
const TS = '2026-01-01T00:00:00.000Z';

let seq = 0;
const ev = (type: string, payload: Record<string, unknown> = {}): LedgerEvent => {
  seq++;
  return { seq, id: `e${seq}`, ts: TS, stream: 'run:r1', type, actor: 'factory', payload, payloadHash: '', prevHash: '', hash: `h${seq}` };
};
const started = () => ev('run.started', { workId: 'w1', repoId: 'repo', track: 'B', traceId: 't', stages: [] });
const stageStart = (stageId: string) => ev('stage.started', { stageId, role: 'developer', sliceId: 'S1' });
const gate = (stageId: string, name: string, passed: boolean, detail: string) => ev('gate.evaluated', { stageId, gate: name, passed, detail });
const stageFailed = (stageId: string, error: string) => ev('stage.failed', { stageId, error });
const runFailed = (usageLimit: unknown) => ev('run.failed', { error: LIMIT_MSG, usageLimit });
const completedFailed = () => ev('run.completed', { status: 'failed', reason: LIMIT_MSG });
const fold = (events: LedgerEvent[]) => new Projector().applyAll(events).state;

test('AC1: run.failed with usageLimit then run.completed{failed} projects the run as interrupted', T, () => {
  const s = fold([started(), runFailed(LIMIT), completedFailed()]);
  assert.equal(s.runs.r1!.status, 'interrupted');
});

test('AC1: an interrupted run counts in kpis.interrupted, not kpis.failed, and still counts in kpis.runs', T, () => {
  const s = fold([started(), runFailed(LIMIT), completedFailed()]);
  assert.deepEqual([s.kpis.interrupted, s.kpis.failed, s.kpis.runs], [1, 0, 1]);
});

test('AC1: a fresh projection has kpis.interrupted equal to 0', T, () => {
  const s = fold([]);
  assert.equal(s.kpis.interrupted, 0);
});

test('AC1: folding does not modify the ledger events', T, () => {
  const events = [started(), runFailed(LIMIT), completedFailed()];
  const before = structuredClone(events);
  fold(events);
  assert.deepEqual(events, before);
});

test('AC1/AC8: run.failed without usageLimit stays failed and counts in kpis.failed, not kpis.interrupted', T, () => {
  const s = fold([started(), ev('run.failed', { error: 'boom', usageLimit: null }), ev('run.completed', { status: 'failed', reason: 'boom' })]);
  assert.deepEqual([s.runs.r1!.status, s.kpis.failed, s.kpis.interrupted], ['failed', 1, 0]);
});

test('AC2: a usage-limit stage.failed before run.failed{usageLimit} is interrupted, not failed', T, () => {
  const s = fold([started(), stageStart('d1'), stageFailed('d1', LIMIT_MSG), runFailed(LIMIT), completedFailed()]);
  assert.equal(s.runs.r1!.stages[0]!.status, 'interrupted');
});

test('AC2: a usage-limit failed gate in an interrupted run counts in neither gatesPassed nor gatesFailed', T, () => {
  const s = fold([started(), stageStart('d1'), gate('d1', 'driver', false, LIMIT_MSG), stageFailed('d1', LIMIT_MSG), runFailed(LIMIT), completedFailed()]);
  assert.deepEqual([s.kpis.gatesPassed, s.kpis.gatesFailed], [0, 0]);
});

test('AC2: in an interrupted run, other failed gates still count in gatesFailed and passed gates in gatesPassed', T, () => {
  const s = fold([
    started(), stageStart('d1'),
    gate('d1', 'lint', true, 'ok'),
    gate('d1', 'tests', false, '2 tests failed'),
    gate('d1', 'driver', false, LIMIT_MSG),
    stageFailed('d1', LIMIT_MSG), runFailed(LIMIT), completedFailed(),
  ]);
  assert.deepEqual([s.kpis.gatesPassed, s.kpis.gatesFailed], [1, 1]);
});

test('AC3: usage-limit text in a stage error without run.failed.usageLimit leaves the stage failed', T, () => {
  const s = fold([started(), stageStart('d1'), stageFailed('d1', LIMIT_MSG), ev('run.failed', { error: 'gate failed', usageLimit: null }), ev('run.completed', { status: 'failed' })]);
  assert.equal(s.runs.r1!.stages[0]!.status, 'failed');
});

test('AC3: usage-limit text in a gate detail without run.failed.usageLimit counts in gatesFailed and the run is failed', T, () => {
  const s = fold([started(), stageStart('d1'), gate('d1', 'tests', false, LIMIT_MSG), stageFailed('d1', LIMIT_MSG), ev('run.failed', { error: 'gate failed', usageLimit: null }), ev('run.completed', { status: 'failed' })]);
  assert.deepEqual([s.kpis.gatesFailed, s.runs.r1!.status, s.kpis.failed, s.kpis.interrupted], [1, 'failed', 1, 0]);
});

test('AC8: a halted run still counts in kpis.halted and a completed run in kpis.completed', T, () => {
  const s = fold([started(), ev('run.halted', { reason: 'trip' }), ev('run.completed', { status: 'halted' })]);
  assert.deepEqual([s.runs.r1!.status, s.kpis.halted, s.kpis.interrupted, s.kpis.failed], ['halted', 1, 0, 0]);
});
