import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Projector } from '../src/core/projections.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';

const T = { timeout: 10_000 };
const TS = '2026-01-01T00:00:00.000Z';
const LIMIT = { resetAt: '2026-01-01T15:22:00.000Z', stated: '5:20pm' };

let seq = 0;
const ev = (run: string, type: string, payload: Record<string, unknown> = {}): LedgerEvent => {
  seq++;
  return { seq, id: `e${seq}`, ts: TS, stream: `run:${run}`, type, actor: 'factory', payload, payloadHash: '', prevHash: '', hash: `h${seq}` };
};
const started = (run = 'r1') => ev(run, 'run.started', { workId: 'w1', repoId: 'repo', track: 'B', traceId: 't', stages: [] });
const declined = (kind?: unknown, run = 'r1') => ev(run, 'run.declined', kind === undefined ? {} : { kind });
const completed = (status: string, run = 'r1') => ev(run, 'run.completed', { status });
const cancelled = (run = 'r1') => ev(run, 'run.cancelled', {});
const abandoned = (run = 'r1') => ev(run, 'run.abandoned', { reason: 'gone' });
const limitFailed = (run = 'r1') => ev(run, 'run.failed', { error: 'limit', usageLimit: LIMIT });
const fold = (events: LedgerEvent[]) => new Projector().applyAll(events).state;
type K = ReturnType<typeof fold>['kpis'] & { cancelled: number; declined: number };
const counts = (s: ReturnType<typeof fold>) => {
  const k = s.kpis as K;
  return { completed: k.completed, halted: k.halted, interrupted: k.interrupted, cancelled: k.cancelled, declined: k.declined, failed: k.failed };
};
const only = (key: string) => ({ completed: 0, halted: 0, interrupted: 0, cancelled: 0, declined: 0, failed: 0, [key]: 1 });
const declinedOf = (s: ReturnType<typeof fold>, id = 'r1') => (s.runs[id] as unknown as { declined?: string }).declined;

test('AC1: a cancelled run is counted only in kpis.cancelled and keeps status cancelled', T, () => {
  const s = fold([started(), cancelled()]);
  assert.deepEqual([counts(s), s.runs.r1!.status], [only('cancelled'), 'cancelled']);
});

test('AC1/AC3: a cancelled run after a pr decline is counted only in kpis.cancelled', T, () => {
  const s = fold([started(), declined('pr'), cancelled()]);
  assert.deepEqual([counts(s), s.runs.r1!.status], [only('cancelled'), 'cancelled']);
});

test('AC3: a cancelled run after a design decline is counted only in kpis.cancelled', T, () => {
  const s = fold([started(), declined('design'), cancelled()]);
  assert.deepEqual(counts(s), only('cancelled'));
});

test('AC3: an abandoned run after a pr decline is counted only in kpis.failed', T, () => {
  const s = fold([started(), declined('pr'), abandoned()]);
  assert.deepEqual(counts(s), only('failed'));
});

test('AC2: pr decline + run.completed completed counts only as declined, declined=pr, status completed', T, () => {
  const s = fold([started(), declined('pr'), completed('completed')]);
  assert.deepEqual([counts(s), declinedOf(s), s.runs.r1!.status], [only('declined'), 'pr', 'completed']);
});

test('AC2: design decline + run.completed halted counts only as declined, declined=design, status halted', T, () => {
  const s = fold([started(), declined('design'), completed('halted')]);
  assert.deepEqual([counts(s), declinedOf(s), s.runs.r1!.status], [only('declined'), 'design', 'halted']);
});

test('AC2: pr decline + run.completed failed counts only as declined, declined=pr, status failed', T, () => {
  const s = fold([started(), declined('pr'), completed('failed')]);
  assert.deepEqual([counts(s), declinedOf(s), s.runs.r1!.status], [only('declined'), 'pr', 'failed']);
});

test('AC2: pr decline + usage limit + run.completed failed counts only as declined, status interrupted', T, () => {
  const s = fold([started(), declined('pr'), limitFailed(), completed('failed')]);
  assert.deepEqual([counts(s), declinedOf(s), s.runs.r1!.status], [only('declined'), 'pr', 'interrupted']);
});

test('AC4: the last run.declined kind wins and the run is counted once in kpis.declined', T, () => {
  const s = fold([started(), declined('design'), declined('pr'), completed('completed')]);
  assert.deepEqual([counts(s), declinedOf(s)], [only('declined'), 'pr']);
});

test('AC5: a declined kind other than pr or design is ignored and the run counts by status', T, () => {
  const s = fold([started(), declined('other'), completed('completed')]);
  assert.deepEqual([counts(s), declinedOf(s)], [only('completed'), undefined]);
});

test('AC5: a run.declined without a kind is ignored and the run counts by status', T, () => {
  const s = fold([started(), declined(), completed('completed')]);
  assert.deepEqual([counts(s), declinedOf(s)], [only('completed'), undefined]);
});

test('AC6: completed, halted, usage limit, failed and abandoned runs are counted as today', T, () => {
  const s = fold([
    started('a'), completed('completed', 'a'),
    started('b'), completed('halted', 'b'),
    started('c'), limitFailed('c'), completed('failed', 'c'),
    started('d'), completed('failed', 'd'),
    started('e'), abandoned('e'),
  ]);
  assert.deepEqual(counts(s), { completed: 1, halted: 1, interrupted: 1, cancelled: 0, declined: 0, failed: 2 });
});

test('AC7: every ended run is in exactly one result count, unended runs in none, kpis.runs counts all', T, () => {
  const s = fold([
    started('a'), completed('completed', 'a'),
    started('b'), completed('halted', 'b'),
    started('c'), limitFailed('c'), completed('failed', 'c'),
    started('d'), completed('failed', 'd'),
    started('e'), abandoned('e'),
    started('f'), cancelled('f'),
    started('g'), declined('pr', 'g'), completed('completed', 'g'),
    started('h'),
    started('i'), ev('i', 'run.awaiting-approval', { kind: 'pr' }),
  ]);
  assert.deepEqual([counts(s), s.kpis.runs], [{ completed: 1, halted: 1, interrupted: 1, cancelled: 1, declined: 1, failed: 2 }, 9]);
});

test('AC8: an empty ledger has kpis.cancelled and kpis.declined equal to 0', T, () => {
  const k = fold([]).kpis as K;
  assert.deepEqual([k.cancelled, k.declined], [0, 0]);
});

test('AC8: a ledger with no cancelled or declined runs has kpis.cancelled and kpis.declined equal to 0', T, () => {
  const k = fold([started(), completed('completed')]).kpis as K;
  assert.deepEqual([k.cancelled, k.declined], [0, 0]);
});

const mainTsx = readFileSync(new URL('../web/src/main.tsx', import.meta.url), 'utf8');

test('AC9: the run list badge reads "declined" in the amber tone when a run has declined set', T, () => {
  assert.match(mainTsx, /\.declined\b[\s\S]{0,200}amber|amber[\s\S]{0,200}\.declined\b/);
  assert.match(mainTsx, /\.declined\s*\?[\s\S]{0,80}['"]declined['"]|>\s*declined\s*</);
});
