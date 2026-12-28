import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judge, range, summarise, type TaskFacts, type TaskResult, type Outcome } from '../src/benchmark/judge.ts';

const T = { timeout: 10_000 };
const r = (outcome: Outcome, over: Partial<TaskResult> = {}): TaskResult => ({
  task: 't', repo: 'tally', outcome, detail: '', costUsd: 0, minutes: 0, falseAlarms: 0, mutants: null, traceable: null, ...over,
});
const many = (n: number, outcome: Outcome): TaskResult[] => Array.from({ length: n }, () => r(outcome));
const noisyInterrupted = (repo = 'ghost'): TaskResult =>
  r('interrupted', { repo, costUsd: 99, minutes: 99, falseAlarms: 7, mutants: { caught: 5, total: 5 }, traceable: false });

const judgeCases: Array<[TaskFacts, Outcome]> = [
  [{ end: 'failed', hiddenTests: true, originalTests: true }, 'failed'],
  [{ end: 'failed', hiddenTests: null, originalTests: false }, 'failed'],
  [{ end: 'needed-a-person', hiddenTests: true, originalTests: true }, 'needed-a-person'],
  [{ end: 'needed-a-person', hiddenTests: false, originalTests: null }, 'needed-a-person'],
  [{ end: 'interrupted', hiddenTests: null, originalTests: null }, 'interrupted'],
  [{ end: 'interrupted', hiddenTests: true, originalTests: true }, 'interrupted'],
  [{ end: 'completed', hiddenTests: true, originalTests: true }, 'passed'],
  [{ end: 'completed', hiddenTests: true, originalTests: false }, 'false-done'],
  [{ end: 'completed', hiddenTests: false, originalTests: true }, 'false-done'],
  [{ end: 'completed', hiddenTests: false, originalTests: false }, 'false-done'],
  [{ end: 'completed', hiddenTests: null, originalTests: true }, 'false-done'],
  [{ end: 'completed', hiddenTests: true, originalTests: null }, 'false-done'],
  [{ end: 'completed', hiddenTests: null, originalTests: null }, 'false-done'],
];
test('judge passes non-completed ends through and passes completed only when both tests are true', T, () => {
  assert.deepEqual(judgeCases.map(([facts]) => judge(facts)), judgeCases.map(([, want]) => want));
});

test('range is the 95% Wilson interval in whole percentages', T, () => {
  assert.deepEqual(range(18, 24), { low: 55, high: 88 });
  assert.deepEqual(range(0, 24), { low: 0, high: 14 });
  assert.deepEqual(range(24, 24), { low: 86, high: 100 });
  assert.deepEqual(range(0, 0), { low: 0, high: 100 });
});

test('summarise counts each outcome and judged excludes interrupted', T, () => {
  const s = summarise([...many(3, 'passed'), ...many(2, 'false-done'), r('failed'), ...many(4, 'needed-a-person'), noisyInterrupted(), noisyInterrupted()]);
  assert.deepEqual(
    [s.passed, s.falseDone, s.failed, s.neededAPerson, s.interrupted, s.judged],
    [3, 2, 1, 4, 2, 10],
  );
});

test('summarise ignores interrupted results in every derived value', T, () => {
  const judged = [
    r('passed', { costUsd: 1, minutes: 10, falseAlarms: 1, mutants: { caught: 1, total: 2 }, traceable: true }),
    r('failed', { costUsd: 2, minutes: 5, falseAlarms: 0, mutants: { caught: 0, total: 2 }, traceable: false }),
  ];
  const withInterrupted = summarise([noisyInterrupted('tally'), ...judged, noisyInterrupted()]);
  assert.deepEqual({ ...withInterrupted, interrupted: 0 }, summarise(judged));
  assert.equal(withInterrupted.interrupted, 2);
});

test('summarise yield is passed share of judged with its Wilson range', T, () => {
  const s = summarise([...many(18, 'passed'), ...many(6, 'failed'), noisyInterrupted()]);
  assert.equal(s.yieldPercent, 75);
  assert.deepEqual(s.range, { low: 55, high: 88 });
});

test('summarise yield is null with the full range when only interrupted results exist', T, () => {
  const s = summarise([noisyInterrupted(), noisyInterrupted()]);
  assert.equal(s.yieldPercent, null);
  assert.deepEqual(s.range, { low: 0, high: 100 });
  assert.equal(s.judged, 0);
});

test('summarise cost and minutes per pass include non-passing judged results', T, () => {
  const s = summarise([
    r('passed', { costUsd: 1, minutes: 10 }), r('passed', { costUsd: 2, minutes: 5 }), r('false-done', { costUsd: 4, minutes: 2 }),
  ]);
  assert.equal(s.costPerPass, 3.5);
  assert.equal(s.minutesPerPass, 8.5);
});

test('summarise cost per pass is not rounded', T, () => {
  const s = summarise([r('passed', { costUsd: 0.5 }), r('passed', { costUsd: 0.25 }), r('passed', { costUsd: 0.25 })]);
  assert.equal(s.costPerPass, 1 / 3);
});

test('summarise cost and minutes per pass are null when nothing passed', T, () => {
  const s = summarise([r('failed', { costUsd: 3, minutes: 4 }), r('false-done', { costUsd: 1, minutes: 1 })]);
  assert.equal(s.costPerPass, null);
  assert.equal(s.minutesPerPass, null);
});

test('summarise mutation percent sums per repo before dividing and has keys only for judged repos', T, () => {
  const s = summarise([
    r('passed', { repo: 'tally', mutants: { caught: 1, total: 1 } }),
    r('failed', { repo: 'tally', mutants: { caught: 0, total: 3 } }),
    r('passed', { repo: 'tally', mutants: null }),
    r('passed', { repo: 'unmeasured', mutants: null }),
    r('failed', { repo: 'empty', mutants: { caught: 0, total: 0 } }),
    noisyInterrupted('ghost'),
  ]);
  assert.deepEqual(s.mutationPercent, { tally: 25, unmeasured: null, empty: null });
});

test('summarise traceable percent ignores null and rounds', T, () => {
  const s = summarise([r('passed', { traceable: true }), r('passed', { traceable: true }), r('failed', { traceable: false }), r('failed', { traceable: null })]);
  assert.equal(s.traceablePercent, 67);
});

test('summarise traceable percent is null when no judged result has traceable set', T, () => {
  assert.equal(summarise([r('passed'), r('failed')]).traceablePercent, null);
});

test('summarise false alarms per run is an unrounded average over judged results', T, () => {
  assert.equal(summarise([r('passed', { falseAlarms: 1 }), r('failed'), r('failed')]).falseAlarmsPerRun, 1 / 3);
  assert.equal(summarise([r('passed', { falseAlarms: 2 }), r('failed', { falseAlarms: 1 })]).falseAlarmsPerRun, 1.5);
});

test('summarise of an empty list is zeros and nulls', T, () => {
  assert.deepEqual(summarise([]), {
    judged: 0, passed: 0, falseDone: 0, failed: 0, neededAPerson: 0, interrupted: 0,
    yieldPercent: null, range: { low: 0, high: 100 }, mutationPercent: {},
    falseAlarmsPerRun: null, costPerPass: null, minutesPerPass: null, traceablePercent: null,
  });
});

test('summarise does not change its input', T, () => {
  const input = [r('passed', { repo: 'b', mutants: { caught: 1, total: 2 } }), noisyInterrupted(), r('failed', { repo: 'a', traceable: true })];
  const before = structuredClone(input);
  summarise(input);
  assert.deepEqual(input, before);
});
