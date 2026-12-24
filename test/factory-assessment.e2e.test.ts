import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { assessRun, type Assessment } from '../src/core/assessment.ts';
import type { RunView } from '../src/core/projections.ts';

const T = { timeout: 90_000 };
const REQUEST = `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.`;

async function harness(opts?: { assess?: (run: RunView) => Assessment }) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-assess-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: new MockDriver(25) }), opts);
  factory.boot(); factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  return factory;
}

async function waitFor<T>(probe: () => T | undefined, what: string, ms = 30_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function startedRun(f: Factory, request = REQUEST, status = 'running') {
  const workId = await f.submitWork({ title: 'slugify', request, mode: 'request' });
  return waitFor(() => {
    const runId = f.projector.state.works[workId]?.runIds[0];
    const run = runId ? f.projector.state.runs[runId] : undefined;
    return run?.status === status && (status !== 'running' || run.stages.some((s) => s.status === 'running')) ? runId : undefined;
  }, `a ${status} run`);
}

const types = (f: Factory, runId: string) => f.deps.ledger.stream(runStream(runId)).map((e) => e.type);
const assessedEvents = (f: Factory, runId: string) => f.deps.ledger.stream(runStream(runId)).filter((e) => e.type === 'run.assessed') as unknown as { payload: Assessment }[];
const settled = (f: Factory, runId: string) => waitFor(() => types(f, runId).some((t) => t === 'run.assessed' || t === 'run.assessment.failed') || undefined, 'the run to be assessed', 30_000);
const statusOf = async (p: Promise<unknown>) => { try { await p; return 'resolved'; } catch (e) { return (e as { status?: number }).status; } };

test('a completed run is assessed once, after run.completed, with facts from assessRun of the projected run (AC1, AC10)', T, async () => {
  const f = await harness();
  const runId = await startedRun(f);
  await f.idle(30_000); await settled(f, runId);
  const t = types(f, runId), assessed = assessedEvents(f, runId);
  assert.equal(assessed.length, 1);
  assert.ok(t.indexOf('run.assessed') > t.indexOf('run.completed') && t.includes('run.completed'), t.join(','));
  assert.deepEqual(assessed[0]!.payload.facts, assessRun(f.projector.state.runs[runId]!).facts);
  assert.equal(f.deps.ledger.verifyChain().ok, true);
});

test('a cancelled run is assessed once after run.cancelled with status cancelled and a cancelled:run finding (AC2)', T, async () => {
  const f = await harness();
  const runId = await startedRun(f);
  f.cancelRun(runId, 'stop');
  await f.idle(30_000); await settled(f, runId);
  const t = types(f, runId), a = assessedEvents(f, runId)[0]!.payload;
  assert.equal(assessedEvents(f, runId).length, 1);
  assert.ok(t.indexOf('run.assessed') > t.indexOf('run.cancelled'), t.join(','));
  assert.equal(a.status, 'cancelled');
  assert.ok(a.wentWrong.some((x) => x.key === 'cancelled:run'));
});

test('a halted run is assessed with status halted and a halt:<role> finding for the halting role (AC3)', T, async () => {
  const f = await harness();
  const runId = await startedRun(f, `${REQUEST}\n[simulate-breakout]`);
  await f.idle(30_000); await settled(f, runId);
  const run = f.projector.state.runs[runId]!, a = assessedEvents(f, runId)[0]!.payload;
  const role = run.stages.find((s) => s.status === 'halted' || s.status === 'failed')?.role ?? run.stages.at(-1)?.role;
  assert.equal(a?.status, 'halted');
  assert.ok(a.wentWrong.some((x) => x.key === `halt:${role}`), JSON.stringify(a.wentWrong));
});

test('an engine failure records run.assessment.failed; on-demand assessRun then assesses once and rejects a repeat with 409 (AC4, AC5, AC10)', T, async () => {
  const f = await harness({ assess: () => { throw new Error('boom'); } });
  const runId = await startedRun(f);
  await f.idle(30_000); await settled(f, runId);
  const failed = f.deps.ledger.stream(runStream(runId)).filter((e) => e.type === 'run.assessment.failed');
  assert.deepEqual(failed.map((e) => e.payload), [{ runId, error: 'boom' }]);
  assert.deepEqual([assessedEvents(f, runId).length, f.projector.state.runs[runId]?.status], [0, 'completed']);
  const g = new Factory(f.deps); g.boot();
  const before = f.deps.ledger.all().length;
  const result = await g.assessRun(runId);
  assert.equal(f.deps.ledger.all().length, before + 1);
  assert.deepEqual(result, assessedEvents(f, runId)[0]?.payload);
  assert.equal(await statusOf(Promise.resolve().then(() => g.assessRun(runId))), 409);
  assert.deepEqual([f.deps.ledger.all().length, assessedEvents(f, runId).length], [before + 1, 1]);
  assert.equal(f.deps.ledger.verifyChain().ok, true);
});

test('assessRun of an unknown run id is a 404 and appends nothing (AC6)', T, async () => {
  const f = await harness();
  const before = f.deps.ledger.all().length;
  assert.equal(await statusOf(Promise.resolve().then(() => f.assessRun('run_doesnotexist'))), 404);
  assert.equal(f.deps.ledger.all().length, before);
});

test('assessRun of a running run is a 409 and appends nothing (AC7)', T, async () => {
  const f = await harness();
  const runId = await startedRun(f);
  const before = f.deps.ledger.all().length;
  const status = await statusOf(Promise.resolve().then(() => f.assessRun(runId)));
  const after = f.deps.ledger.all().length;
  f.cancelRun(runId); await f.idle(30_000);
  assert.deepEqual([status, after], [409, before]);
});

test('a run abandoned on boot is not auto-assessed and assessRun of it is a 409 that appends nothing (AC8, AC10)', T, async () => {
  const f = await harness();
  f.deps.ledger.append({ stream: runStream('run_bootfixture'), type: 'run.started', actor: 'factory', payload: { workId: 'work_x', stages: [] } });
  const g = new Factory(f.deps); g.boot();
  assert.ok(g.projector.state.runs['run_bootfixture']?.abandonReason);
  const before = f.deps.ledger.all().length;
  assert.equal(await statusOf(Promise.resolve().then(() => g.assessRun('run_bootfixture'))), 409);
  assert.deepEqual([f.deps.ledger.all().length, assessedEvents(f, 'run_bootfixture').length], [before, 0]);
  assert.equal(f.deps.ledger.verifyChain().ok, true);
});

test('assessRun of a run awaiting approval is a 409 and appends nothing (AC9)', T, async () => {
  const f = await harness();
  const m = f.manifest()!;
  f.manifest = () => ({ ...m, permissions: { ...m.permissions, push: true } });
  const runId = await startedRun(f, REQUEST, 'awaiting-approval');
  const before = f.deps.ledger.all().length;
  const status = await statusOf(Promise.resolve().then(() => f.assessRun(runId)));
  const after = f.deps.ledger.all().length;
  f.approvePr(runId, false); await f.idle(30_000);
  assert.deepEqual([status, after], [409, before]);
});
