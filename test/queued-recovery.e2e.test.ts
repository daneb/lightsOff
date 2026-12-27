import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import { runStream } from '../src/agents/pipeline.ts';
import type { Ledger } from '../src/core/ledger.ts';
const ROOT = join(import.meta.dirname, '..');
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.';
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
/** A first life with a verified environment that never starts runs (maxParallelRuns: 0); every item ends awaiting approval. */
async function firstLife(n: number) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-queued-'));
  const repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }), { maxParallelRuns: 0 });
  factory.boot();
  factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  assert.equal(factory.projector.state.setup.status, 'verified');
  const works: string[] = [];
  for (let i = 0; i < n; i++) works.push(await factory.submitWork({ title: `queued item ${i}`, request: REQUEST, mode: 'request', grants: ['src/slugify.js'] }));
  await factory.idle();
  for (const w of works) assert.equal(factory.projector.state.works[w].status, 'awaiting-approval');
  return { config, factory, works };
}
function interrupted(ledger: Ledger, workId: string, resetAt: string) {
  const runId = `run_queuedrecovery${workId}`;
  const error = "You've hit your 5-hour limit · resets 3am (UTC)";
  ledger.append({ stream: `work:${workId}`, type: 'work.dispatched', actor: 'agent:supervisor', payload: { runId } });
  ledger.append({ stream: runStream(runId), type: 'run.started', actor: 'factory', payload: { workId, title: 'interrupted', track: 'S', stages: [] } });
  ledger.append({ stream: runStream(runId), type: 'run.failed', actor: 'factory', payload: { error, usageLimit: { resetAt, stated: '3am (UTC)' } } });
  ledger.append({ stream: runStream(runId), type: 'run.completed', actor: 'factory', payload: { status: 'failed', reason: error } });
  ledger.append({ stream: `work:${workId}`, type: 'work.finished', actor: 'factory', payload: { status: 'waiting-quota', runId } });
}
function restart(config: FactoryConfig) {
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }), { maxParallelRuns: 2 });
  const since = factory.deps.ledger.head.seq;
  const boot = factory.boot();
  return { factory, boot, since };
}
/** Work ids of runs started after `since`, in ledger order. */
const started = (f: Factory, since: number) => f.deps.ledger.all().filter((e) => e.seq > since && e.type === 'run.started').map((e) => (e.payload as { workId: string }).workId);
async function waitFor(cond: () => boolean, ms = 10_000) { const until = Date.now() + ms; while (!cond() && Date.now() < until) await new Promise((r) => setTimeout(r, 25)); }
function shutdown(f: Factory) { f.releaseQuotaHold(); f.deps.ledger.close(); }

test('AC1: queued work that never started runs after restart, in queued order, each exactly once', { timeout: 240_000 }, async () => {
  const { config, factory: first, works: [b, a] } = await firstLife(2);
  first.approvePlan(a);
  first.approvePlan(b);
  first.deps.ledger.close();
  const { factory, since } = restart(config);
  try {
    await factory.idle();
    assert.deepEqual(started(factory, since), [a, b]);
  } finally { shutdown(factory); }
});

test('AC2: only items with status queued are recovered', { timeout: 240_000 }, async () => {
  const { config, factory: first, works: [awaiting, done, rejected, control] } = await firstLife(4);
  first.approvePlan(done);
  first.deps.ledger.append({ stream: `work:${done}`, type: 'work.finished', actor: 'factory', payload: { status: 'done' } });
  first.declinePlan(rejected);
  first.approvePlan(control);
  first.deps.ledger.close();
  const { factory, since } = restart(config);
  try {
    await factory.idle();
    assert.deepEqual(started(factory, since), [control]);
    const { works } = factory.projector.state;
    assert.deepEqual([works[awaiting].status, works[done].status, works[rejected].status], ['awaiting-approval', 'done', 'rejected']);
  } finally { shutdown(factory); }
});

test('AC3: recovered queued work waits for a hold and starts after the held work', { timeout: 240_000 }, async () => {
  const { config, factory: first, works: [queued, held] } = await firstLife(2);
  first.approvePlan(queued);
  first.approvePlan(held);
  interrupted(first.deps.ledger, held, iso(2_000));
  first.deps.ledger.close();
  const { factory, since } = restart(config);
  try {
    assert.ok(factory.quotaHold, 'a hold is in force after boot');
    assert.deepEqual(started(factory, since), [], 'nothing starts while the hold is in force');
    await waitFor(() => factory.quotaHold === null && started(factory, since).length > 0);
    await factory.idle();
    assert.deepEqual(started(factory, since), [held, queued]);
  } finally { shutdown(factory); }
});

test('AC4: a broken ledger chain starts nothing, even for queued work', { timeout: 180_000 }, async () => {
  const { config, factory: first, works: [w] } = await firstLife(1);
  first.approvePlan(w);
  first.deps.ledger.close();
  const db = new DatabaseSync(join(config.home, 'ledger.db'));
  db.exec("DROP TRIGGER events_no_update; UPDATE events SET payload = '{\"tampered\":true}' WHERE seq = 1;");
  db.close();
  const { factory, boot, since } = restart(config);
  try {
    await factory.idle();
    assert.deepEqual(boot, { chainOk: false });
    assert.deepEqual(started(factory, since), []);
  } finally { shutdown(factory); }
});

test('AC5: with no verified environment nothing starts and the item stays queued', { timeout: 60_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-queued-'));
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  const { ledger } = createDeps(config, { mock: new MockDriver(0) });
  const w = 'wk_queuednoenv';
  ledger.append({ stream: `work:${w}`, type: 'work.created', actor: 'user', payload: { title: 'no env', request: REQUEST, repoId: null, mode: 'request', grants: [], redactedSecrets: 0 } });
  ledger.append({ stream: `work:${w}`, type: 'work.plan.proposed', actor: 'agent:supervisor', payload: { plan: { needsApproval: false }, repoId: 'repo_none' } });
  ledger.close();
  const { factory, since } = restart(config);
  try {
    await factory.idle();
    assert.deepEqual(started(factory, since), []);
    assert.equal(factory.projector.state.works[w].status, 'queued');
  } finally { shutdown(factory); }
});
