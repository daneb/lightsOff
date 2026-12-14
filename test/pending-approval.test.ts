import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Projector } from '../src/core/projections.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';

const T = { timeout: 10_000 };
const R = 'r1';
let seq = 0;
const ev = (type: string, payload: Record<string, unknown> = {}): LedgerEvent => {
  seq++;
  return { seq, id: `e${seq}`, ts: `2026-01-01T00:00:${String(seq % 60).padStart(2, '0')}Z`, stream: `run:${R}`, type, actor: 'factory', payload, payloadHash: '', prevHash: '', hash: `h${seq}` };
};
const started = () => ev('run.started', { workId: 'w1', title: 't', repoId: 'repo', track: 'standard', traceId: 'tr', stages: [] });
const D = { summary: 'Add a widget', adr: { context: 'c', decision: 'd', consequences: 'q' }, risks: [{ risk: 'r', mitigation: 'm', severity: 'low' }], slices: [{ id: 'S1', title: 'one', estimatedLines: 40 }] };
const designPause = () => ev('run.awaiting-approval', { kind: 'design', design: D });
const prPause = () => ev('run.awaiting-approval', { kind: 'pr', branches: ['factory/wk/s1'] });
const run = (...events: LedgerEvent[]) => new Projector().applyAll(events).state.runs[R];

test('AC1: a design pause is projected with kind design and its design', T, () => {
  const r = run(started(), designPause());
  assert.equal(r.status, 'awaiting-approval');
  assert.equal(r.pendingApproval?.kind, 'design');
  assert.deepEqual(r.pendingApproval?.design, D);
});

test('AC2: a PR pause is projected as kind pr', T, () => {
  const r = run(started(), prPause());
  assert.equal(r.status, 'awaiting-approval');
  assert.equal(r.pendingApproval?.kind, 'pr');
});

test('AC3: a legacy pause without kind defaults to pr', T, () => {
  const r = run(started(), ev('run.awaiting-approval', { branches: ['b'] }));
  assert.equal(r.pendingApproval?.kind, 'pr');
});

test('AC4: approving a design pause clears pendingApproval and resumes running', T, () => {
  const r = run(started(), designPause(), ev('run.approved'));
  assert.equal(r.pendingApproval, undefined);
  assert.equal(r.status, 'running');
});

test('AC4: approving a PR pause clears pendingApproval and resumes running', T, () => {
  const r = run(started(), prPause(), ev('run.approved'));
  assert.equal(r.pendingApproval, undefined);
  assert.equal(r.status, 'running');
});

test('AC5: declining a design pause clears pendingApproval and resumes running', T, () => {
  const r = run(started(), designPause(), ev('run.declined'));
  assert.equal(r.pendingApproval, undefined);
  assert.equal(r.status, 'running');
});

test('AC5: declining a PR pause clears pendingApproval and resumes running', T, () => {
  const r = run(started(), prPause(), ev('run.declined'));
  assert.equal(r.pendingApproval, undefined);
  assert.equal(r.status, 'running');
});

test('AC6: run.completed clears pendingApproval and takes the payload status', T, () => {
  const r = run(started(), designPause(), ev('run.completed', { status: 'completed' }));
  assert.equal(r.pendingApproval, undefined);
  assert.equal(r.status, 'completed');
});

test('AC6: run.abandoned clears pendingApproval and marks the run failed', T, () => {
  const r = run(started(), prPause(), ev('run.abandoned'));
  assert.equal(r.pendingApproval, undefined);
  assert.equal(r.status, 'failed');
});

test('AC7: a run that never paused has no pendingApproval', T, () => {
  const r = run(started());
  assert.equal(r.pendingApproval, undefined);
});

test('AC8: a later PR pause replaces an earlier design pause without stale design', T, () => {
  const r = run(started(), designPause(), ev('run.approved'), prPause());
  assert.equal(r.pendingApproval?.kind, 'pr');
  assert.equal(r.pendingApproval?.design, undefined);
});
