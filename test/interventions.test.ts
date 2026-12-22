import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { Projector } from '../src/core/projections.ts';
import { validateIntervention } from '../src/core/interventions.ts';
const T = { timeout: 10_000 };
let n = 0;
const ev = (seq: number, stream: string, type: string, payload: Record<string, unknown>): LedgerEvent =>
  ({ seq, id: `e${++n}`, ts: `2026-01-01T00:00:${String(seq).padStart(2, '0')}Z`, stream, type, actor: 'factory', payload, payloadHash: '', prevHash: '', hash: '' });
const manifest = { repos: [{ id: 'textkit', name: 'textkit', location: '/tmp/textkit' }] };
const BASE: LedgerEvent[] = [
  ev(1, 'env', 'env.manifest.verified', { manifest }),
  ev(2, 'work:w1', 'work.created', { title: 'slugify', repoId: 'textkit' }),
  ev(3, 'run:r1', 'run.started', { workId: 'w1', repoId: 'textkit', track: 'S', traceId: 't', stages: [] }),
  ev(4, 'run:r1', 'stage.started', { stageId: 's1', role: 'developer', sliceId: null }),
  ev(5, 'run:r1', 'tripwire.tripped', { stageId: 's1', role: 'developer', id: 'shell-denied', severity: 'high', message: 'denied' }),
  ev(6, 'run:r1', 'gate.evaluated', { stageId: 's1', gate: 'tests', passed: true, detail: '' }),
  ev(7, 'run:r2', 'run.started', { workId: 'w1', repoId: 'textkit', track: 'S', traceId: 't', stages: [] }),
  ev(8, 'run:r2', 'tripwire.tripped', { stageId: 's9', role: 'developer', id: 'path-denied', severity: 'high', message: 'denied' }),
];
const ctxOf = (events: LedgerEvent[]) => ({
  state: new Projector().applyAll(events).state,
  manifest,
  runEvents: (runId: string) => events.filter((e) => e.stream === `run:${runId}`),
});
const ctx = ctxOf(BASE);
const status = (body: unknown, c = ctx) => { const r = validateIntervention(body, c); return r.ok ? 200 : r.status; };
test('AC23/AC9/AC12: valid input yields its payload; false-alarm adds the tripped tripwire id', T, () => {
  assert.deepEqual(validateIntervention({ kind: 'manual-fix', note: 'fixed it', runId: 'r1', workId: 'w1', repoId: 'textkit' }, ctx),
    { ok: true, payload: { kind: 'manual-fix', note: 'fixed it', runId: 'r1', workId: 'w1', repoId: 'textkit' } });
  assert.deepEqual(validateIntervention({ kind: 'plan-override', note: 'n' }, ctx), { ok: true, payload: { kind: 'plan-override', note: 'n' } });
  assert.deepEqual(validateIntervention({ kind: 'false-alarm', note: 'n', runId: 'r1', tripSeq: 5 }, ctx),
    { ok: true, payload: { kind: 'false-alarm', note: 'n', runId: 'r1', tripSeq: 5, tripwireId: 'shell-denied' } });
});
test('AC4/AC5/AC6/AC7/AC8/AC10/AC11: invalid bodies are 400; a 500-char note is 200', T, () => {
  const cases: unknown[] = [
    { note: 'n' }, { kind: 3, note: 'n' }, { kind: 'oops', note: 'n' }, null,
    { kind: 'other' }, { kind: 'other', note: '' }, { kind: 'other', note: 'x'.repeat(501) },
    { kind: 'other', note: 'n', runId: 'nope' }, { kind: 'other', note: 'n', workId: 'nope' }, { kind: 'other', note: 'n', repoId: 'nope' },
    { kind: 'false-alarm', note: 'n', tripSeq: 5 }, { kind: 'false-alarm', note: 'n', runId: 'r1' },
    { kind: 'false-alarm', note: 'n', runId: 'r1', tripSeq: 99 }, { kind: 'false-alarm', note: 'n', runId: 'r1', tripSeq: 6 },
    { kind: 'false-alarm', note: 'n', runId: 'r1', tripSeq: 8 },
  ];
  assert.deepEqual(cases.map((b) => status(b)), cases.map(() => 400));
  assert.equal(status({ kind: 'other', note: 'x'.repeat(500) }), 200);
  assert.equal(status({ kind: 'other', note: 'n', repoId: 'textkit' }, { ...ctx, manifest: { repos: [] } }), 400);
});
test('AC13/AC14: a repeated false-alarm is 409; a repeated other kind is 200', T, () => {
  const fa = ctxOf([...BASE, ev(9, 'factory', 'operator.intervention', { kind: 'false-alarm', note: 'fine', runId: 'r1', tripSeq: 5, tripwireId: 'shell-denied' })]);
  assert.equal(status({ kind: 'false-alarm', note: 'again', runId: 'r1', tripSeq: 5 }, fa), 409);
  const fix = ctxOf([...BASE, ev(9, 'factory', 'operator.intervention', { kind: 'manual-fix', note: 'n', runId: 'r1' })]);
  assert.equal(status({ kind: 'manual-fix', note: 'n', runId: 'r1' }, fix), 200);
});
test('inherited object names are not runs or work items, and an event naming one still replays', T, () => {
  for (const name of ['constructor', '__proto__', 'toString']) {
    assert.equal(status({ kind: 'other', note: 'n', runId: name }), 400, `runId ${name}`);
    assert.equal(status({ kind: 'other', note: 'n', workId: name }), 400, `workId ${name}`);
    const { state } = new Projector().applyAll([...BASE, ev(9, 'factory', 'operator.intervention', { kind: 'other', note: 'n', runId: name })]);
    assert.equal(state.interventions.length, 1);
    assert.deepEqual(state.runs.r1.interventions, []);
  }
});
