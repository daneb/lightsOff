import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Projector, type RunView } from '../src/core/projections.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { assessRun } from '../src/core/assessment.ts';

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T00:10:00.000Z';
const runOf = (events: [string, Record<string, unknown>][]): RunView => {
  const evs: LedgerEvent[] = events.map(([type, payload], i) => ({ seq: i + 1, id: `e${i + 1}`, ts: i === events.length - 1 ? T1 : T0, stream: 'run:r1', type, actor: 'factory', payload, payloadHash: '', prevHash: '', hash: `h${i + 1}` }));
  return new Projector().applyAll(evs).state.runs.r1!;
};
const started: [string, Record<string, unknown>] = ['run.started', { workId: 'w1', repoId: 'repo', track: 'B', traceId: 't', stages: ['developer'] }];
const slices: [string, Record<string, unknown>] = ['run.slices', { slices: [{ id: 'S1', title: 'one' }] }];

const cleanRun = () => runOf([
  started, slices,
  ['stage.started', { stageId: 'd1', role: 'developer', sliceId: 'S1' }],
  ['gate.evaluated', { stageId: 'd1', gate: 'tests-pass', passed: true, detail: 'ok' }],
  ['stage.completed', { stageId: 'd1', diff: { files: 1, lines: 10 } }],
  ['run.completed', { status: 'completed' }],
]);

const rerunRun = () => runOf([
  started, slices,
  ['stage.started', { stageId: 'd1', role: 'developer', sliceId: 'S1' }],
  ['gate.evaluated', { stageId: 'd1', gate: 'tests-pass', passed: false, detail: '2 failing' }],
  ['stage.failed', { stageId: 'd1', error: 'gate failed' }],
  ['stage.started', { stageId: 'd2', role: 'developer', sliceId: 'S1' }],
  ['tripwire.tripped', { stageId: 'd2', role: 'developer', id: 'write-outside-scope', severity: 'halt', message: 'wrote x' }],
  ['gate.evaluated', { stageId: 'd2', gate: 'tests-pass', passed: true, detail: 'ok' }],
  ['stage.completed', { stageId: 'd2', diff: { files: 1, lines: 12 } }],
  ['run.completed', { status: 'completed' }],
]);

type Finding = { key: string; text?: string; evidence: string[] };
const findingsOf = (a: ReturnType<typeof assessRun>): Finding[] => [...(a.wentWell as Finding[]), ...(a.wentWrong as Finding[])];

test('AC5: every evidence value names a stage, gate, tripwire or slice of the run', { timeout: 10_000 }, () => {
  const run = rerunRun();
  const known = new Set(['d1', 'd2', 'tests-pass', 'write-outside-scope', 'S1']);
  const evidence = findingsOf(assessRun(run)).flatMap((f) => f.evidence);
  assert.ok(evidence.length > 0);
  assert.deepEqual(evidence.filter((v) => !known.has(v)), []);
});

test('AC6: a developer stage run twice for S1 is reported as a rerun with count 2', { timeout: 10_000 }, () => {
  const a = assessRun(rerunRun());
  assert.equal(a.facts.reruns.S1, 2);
  const f = (a.wentWrong as Finding[]).find((x) => x.key === 'rerun:developer');
  assert.ok(f, 'expected a rerun:developer finding');
  assert.ok(f.evidence.includes('S1'));
  assert.match(JSON.stringify({ text: f.text, evidence: f.evidence }), /\b2\b/);
});

test('AC7: a clean completed run has nothing in wentWrong', { timeout: 10_000 }, () => {
  assert.deepEqual(assessRun(cleanRun()).wentWrong, []);
});

test('AC8: problem keys follow <kind>:<subject> and action keys reference findings', { timeout: 10_000 }, () => {
  const a = assessRun(rerunRun());
  const keys = findingsOf(a).map((f) => f.key);
  assert.ok((a.wentWrong as Finding[]).length > 0);
  assert.deepEqual((a.wentWrong as Finding[]).filter((f) => !/^(gate|tripwire|halt|rerun|cancelled):.+$/.test(f.key)), []);
  assert.deepEqual((a.actions as { key: string }[]).filter((x) => !keys.includes(x.key)), []);
});

test('AC9: assessRun is deterministic and does not mutate its input', { timeout: 10_000 }, () => {
  const run = rerunRun();
  const before = structuredClone(run);
  const first = assessRun(run);
  const second = assessRun(run);
  assert.deepEqual(first, second);
  assert.deepEqual(run, before);
});

test('AC12: a run that is not a resumption has no resumedFrom', { timeout: 10_000 }, () => {
  const a = assessRun(cleanRun()) as unknown as Record<string, unknown>;
  assert.equal(a.version, 1);
  assert.equal(a.resumedFrom, undefined);
});
