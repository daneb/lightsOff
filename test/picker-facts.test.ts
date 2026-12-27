import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import * as picker from '../src/agents/picker.ts';
import { pickIssue, type PickerState } from '../src/agents/picker.ts';
const { MAX_RESTARTS, RESTART_REASON } = picker;
const pickerFacts: typeof picker.pickerFacts = (...a) => picker.pickerFacts(...a);
const runToResume: typeof picker.runToResume = (...a) => picker.runToResume(...a);
import type { RunView, WorkView } from '../src/core/projections.ts';
import type { IssueLink } from '../src/safety/merge-policy.ts';

const T = { timeout: 10_000 };
const NOW = Date.parse('2026-06-01T12:00:00.000Z');
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
const issue = (number: number, repo = 'acme/app'): IssueLink => ({ repo, number, url: `https://github.com/${repo}/issues/${number}`, authorAssociation: 'OWNER', injection: [] });
/** A picked work item of acme/app; pass `picked: undefined` for one that isn't picked. */
const work = (id: string, status: string, o: Partial<WorkView> = {}): WorkView =>
  ({ id, title: id, repoId: 'acme/app', status, createdAt: ago(1), messages: [], specAccepted: false, runIds: [], grants: [], picked: true, ...o });
const run = (id: string, o: Partial<RunView> = {}): RunView =>
  ({ id, workId: 'w', title: id, repoId: 'acme/app', track: 'S', status: 'completed', startedAt: ago(1), traceId: id, plannedStages: [], stages: [], slices: [], trips: [], interventions: [], acknowledged: false, costUsd: 0, changedLines: 0, ...o });
const st = (works: WorkView[], runs: RunView[] = []): PickerState =>
  ({ works: Object.fromEntries(works.map((w) => [w.id, w])), runs: Object.fromEntries(runs.map((r) => [r.id, r])) });
const O = { repoId: 'acme/app', now: NOW, readOnly: false, held: false, openPrs: 0 };
const facts = (s: PickerState, o: Partial<typeof O & { resumedAt: string }> = {}) => pickerFacts(s, { ...O, ...o });
const BUSY = ['scoping', 'queued', 'running', 'waiting-quota', 'splitting', 'blocked'];
const IDLE = ['done', 'failed', 'halted', 'rejected', 'split', 'needs-info', 'spec-review', 'awaiting-approval', 'split-proposed'];
const WAITING = ['needs-info', 'spec-review', 'awaiting-approval', 'split-proposed'];
/** A picked failed item whose runs r1..rN were all abandoned by a restart; only the last is not superseded. */
const cutOff = (restarts: number, o: Partial<RunView> = {}) => {
  const ids = ['r1', 'r2', 'r3'].slice(0, restarts);
  const runs = ids.map((id, i) => run(id, { status: 'failed', abandonReason: RESTART_REASON, ...(i < ids.length - 1 ? { supersededBy: ids[i + 1] } : o) }));
  return st([work('w', 'failed', { runIds: ids })], runs);
};

test('AC1: picked work is marked by factory:picker and survives a restart; other work is unchanged', T, async () => {
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-picked-')), '.factory') });
  const first = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  let second: Factory | undefined;
  try {
    first.boot();
    const picked = await first.submitWork({ title: 'picked', request: 'Add a slugify function.', mode: 'request', picked: true });
    const plain = await first.submitWork({ title: 'plain', request: 'Add a slugify function.', mode: 'request' });
    await first.idle(5_000);
    const created = (f: Factory, id: string) => f.deps.ledger.stream(`work:${id}`).find((e) => e.type === 'work.created')!;
    assert.equal(created(first, picked).actor, 'factory:picker');
    assert.equal((created(first, picked).payload as Record<string, unknown>).picked, true);
    assert.equal(created(first, plain).actor, 'user');
    assert.equal(Object.hasOwn(created(first, plain).payload, 'picked'), false);
    assert.equal(first.projector.state.works[picked]!.picked, true);
    assert.equal(Object.hasOwn(first.projector.state.works[plain]!, 'picked'), false);
    first.deps.ledger.close();
    second = new Factory(createDeps(config, { mock: new MockDriver(0) }));
    second.boot();
    assert.equal(second.projector.state.works[picked]!.picked, true);
    assert.equal(Object.hasOwn(second.projector.state.works[plain]!, 'picked'), false);
  } finally {
    try { first.deps.ledger.close(); } catch { /* already closed */ }
    second?.deps.ledger.close();
  }
});

test('AC2: busy is true only for picked work with an in-progress status, of any repo', T, () => {
  assert.deepEqual(BUSY.map((s) => facts(st([work('w', s)])).busy), BUSY.map(() => true));
  assert.deepEqual(BUSY.map((s) => facts(st([work('w', s, { picked: undefined })])).busy), BUSY.map(() => false));
  assert.deepEqual(IDLE.map((s) => facts(st([work('w', s)])).busy), IDLE.map(() => false));
  assert.equal(facts(st([work('w', 'running', { repoId: 'acme/other' })])).busy, true);
});

test('AC3: spentUsd sums costs of runs started or ended in the 24 hours before now', T, () => {
  const runs = [
    run('a', { startedAt: ago(24.5), endedAt: ago(23), costUsd: 1 }),
    run('b', { startedAt: ago(30), costUsd: 2, status: 'running' }),
    run('c', { startedAt: 'not a time', costUsd: 4 }),
    run('d', { startedAt: ago(30), endedAt: ago(25), costUsd: 8 }),
  ];
  assert.equal(facts(st([work('w', 'done', { picked: undefined })], runs)).spentUsd, 7);
});

test('AC4: waiting is openPrs plus picked items waiting for a person, of any repo', T, () => {
  const picked = WAITING.map((s, i) => work(`p${i}`, s, { repoId: i === 0 ? 'acme/other' : 'acme/app' }));
  const plain = WAITING.map((s, i) => work(`u${i}`, s, { picked: undefined }));
  assert.equal(facts(st([...picked, ...plain]), { openPrs: 2 }).waiting, 6);
  assert.equal(facts(st(plain), { openPrs: 2 }).waiting, 2);
});

test('AC5: failuresInARow counts failed and halted picked items, newest first, until done', T, () => {
  const seq = (...statuses: string[]) => statuses.map((s, i) => work(`w${i}`, s, { createdAt: ago(i + 1) }));
  assert.equal(facts(st(seq('failed', 'halted', 'done', 'failed'))).failuresInARow, 2);
  assert.equal(facts(st(seq('done', 'failed', 'failed'))).failuresInARow, 0);
  const mixed = st([
    work('f1', 'failed', { createdAt: ago(1) }),
    work('cx', 'halted', { createdAt: ago(2), runIds: ['rc'] }),
    work('rj', 'rejected', { createdAt: ago(3) }),
    work('up', 'failed', { createdAt: ago(3.5), picked: undefined }),
    work('rn', 'running', { createdAt: ago(4) }),
    work('f2', 'failed', { createdAt: ago(5) }),
    work('dn', 'done', { createdAt: ago(6) }),
    work('f3', 'failed', { createdAt: ago(7) }),
  ], [run('rc', { status: 'cancelled' })]);
  assert.equal(facts(mixed).failuresInARow, 2);
  const three = st(seq('failed', 'failed', 'failed'));
  assert.equal(facts(three, { resumedAt: ago(2) }).failuresInARow, 1);
  assert.equal(facts(three, { resumedAt: ago(0.5) }).failuresInARow, 0);
  assert.equal(facts(st(seq('failed', 'failed').map((w) => ({ ...w, picked: undefined })))).failuresInARow, 0);
});

test('AC6: work cut off by a restart is resumable until MAX_RESTARTS', T, () => {
  assert.equal(MAX_RESTARTS, 3);
  assert.equal(RESTART_REASON, 'factory restarted during run');
  const view = (s: PickerState) => ({ busy: facts(s).busy, resume: runToResume(s), failures: facts(s).failuresInARow });
  assert.deepEqual(view(cutOff(1)), { busy: true, resume: 'r1', failures: 0 });
  assert.deepEqual(view(cutOff(2)), { busy: true, resume: 'r2', failures: 0 });
  assert.deepEqual(view(cutOff(3)), { busy: false, resume: undefined, failures: 1 });
  assert.deepEqual(view(cutOff(1, { supersededBy: 'r9' })), { busy: false, resume: undefined, failures: 1 });
});

test('AC7: runToResume returns the last run of the oldest resumable picked item', T, () => {
  const abandoned = (id: string) => run(id, { status: 'failed', abandonReason: RESTART_REASON });
  const newer = work('wn', 'failed', { createdAt: ago(1), runIds: ['n1'] });
  const older = work('wo', 'failed', { createdAt: ago(5), runIds: ['o0', 'o1'] });
  const plain = work('wu', 'failed', { createdAt: ago(10), runIds: ['u1'], picked: undefined });
  const runs = [abandoned('n1'), run('o0', { status: 'failed' }), abandoned('o1'), abandoned('u1')];
  assert.equal(runToResume(st([newer, older, plain], runs)), 'o1');
  assert.equal(runToResume(st([plain], runs)), undefined);
  assert.equal(runToResume(st([])), undefined);
});

test('AC8: taken lists issue numbers of repoId items only, once each', T, () => {
  const s = st([
    work('a', 'done', { issue: issue(5) }),
    work('b', 'failed', { issue: issue(5), picked: undefined }),
    work('c', 'running', { issue: issue(7), picked: undefined }),
    work('d', 'done'),
    work('e', 'done', { repoId: 'acme/other', issue: issue(9, 'acme/other') }),
  ]);
  assert.deepEqual([...facts(s).taken].sort((x, y) => x - y), [5, 7]);
});

test('AC9: readOnly and held are passed through and the arguments are unchanged', T, () => {
  const s = cutOff(1);
  const o = { ...O, resumedAt: ago(10) };
  const before = structuredClone({ s, o });
  assert.deepEqual([[true, false], [false, true]].map(([readOnly, held]) => {
    const f = pickerFacts(s, { ...o, readOnly: readOnly!, held: held! });
    return [f.readOnly, f.held];
  }), [[true, false], [false, true]]);
  pickerFacts(s, o);
  runToResume(s);
  assert.deepEqual({ s, o }, before);
});

test('AC10: pickerFacts feeds pickIssue; resumedAt clears the failed-issues row', T, () => {
  const s = st([work('w1', 'failed', { createdAt: ago(2) }), work('w2', 'failed', { createdAt: ago(1) })]);
  const backlog = [{ number: 42, title: 'issue 42', url: 'https://github.com/acme/app/issues/42', createdAt: ago(48), author: 'dev', labels: [DEFAULT_CONFIG.picker.label], triaged: true }];
  assert.deepEqual(pickIssue(backlog, DEFAULT_CONFIG.picker, facts(s)), { wait: 'failed issues in a row: 2' });
  assert.deepEqual(pickIssue(backlog, DEFAULT_CONFIG.picker, facts(s, { resumedAt: ago(0.5) })), { issue: 42 });
});
