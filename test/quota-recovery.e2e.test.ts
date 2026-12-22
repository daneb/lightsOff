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
import type { Ledger, LedgerEvent } from '../src/core/ledger.ts';
const ROOT = join(import.meta.dirname, '..');
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.';
type Status = { status?: number; message: string };
const MIN = 60_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
async function firstLife(n: number) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-quota-'));
  const repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  factory.boot();
  factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  assert.equal(factory.projector.state.setup.status, 'verified');
  const works: string[] = [];
  for (let i = 0; i < n; i++) works.push(await factory.submitWork({ title: `held item ${i}`, request: REQUEST, mode: 'request', grants: ['src/slugify.js'] }));
  await factory.idle();
  return { config, ledger: factory.deps.ledger, works };
}
let copies = 0;
function interrupted(ledger: Ledger, workId: string, resetAt: string | null) {
  const runId = `run_quotarecovery${++copies}`;
  const error = resetAt ? "You've hit your 5-hour limit · resets 3am (UTC)" : 'spec stage failed: schema validation';
  ledger.append({ stream: `work:${workId}`, type: 'work.dispatched', actor: 'agent:supervisor', payload: { runId } });
  ledger.append({ stream: runStream(runId), type: 'run.started', actor: 'factory', payload: { workId, title: 'interrupted', track: 'S', stages: [] } });
  ledger.append({ stream: runStream(runId), type: 'run.failed', actor: 'factory', payload: { error, usageLimit: resetAt ? { resetAt, stated: '3am (UTC)' } : null } });
  ledger.append({ stream: runStream(runId), type: 'run.completed', actor: 'factory', payload: { status: 'failed', reason: error } });
  ledger.append({ stream: `work:${workId}`, type: 'work.finished', actor: 'factory', payload: { status: 'waiting-quota', runId } });
  return runId;
}
function restart(config: FactoryConfig, maxParallelRuns = 2) {
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }), { maxParallelRuns });
  const since = factory.deps.ledger.head.seq;
  let active = 0, peak = 0;
  factory.deps.ledger.subscribe((e) => {
    if (e.type === 'run.started') peak = Math.max(peak, ++active);
    if (e.type === 'run.completed') active--;
  });
  const boot = factory.boot();
  return { factory, boot, since, peak: () => peak };
}
const after = (f: Factory, since: number, type: string): LedgerEvent[] => f.deps.ledger.all().filter((e) => e.seq > since && e.type === type);
const dispatchedWork = (e: LedgerEvent) => e.stream.slice('work:'.length);
const resumedFrom = (f: Factory, runId: string) => (f.deps.ledger.stream(runStream(runId)).find((e) => e.type === 'run.resumed')?.payload as { fromRunId?: string } | undefined)?.fromRunId;
const supersededBy = (f: Factory, runId: string) => (f.deps.ledger.stream(runStream(runId)).find((e) => e.type === 'run.superseded')?.payload as { byRunId?: string } | undefined)?.byRunId;
const newRunOf = (f: Factory, since: number, workId: string) => (after(f, since, 'work.dispatched').find((e) => dispatchedWork(e) === workId)?.payload as { runId: string } | undefined)?.runId;
const untils = (held: LedgerEvent[]) => held.map((e) => (e.payload as { until: string }).until);
async function waitFor(cond: () => boolean, ms = 10_000) { const until = Date.now() + ms; while (!cond() && Date.now() < until) await new Promise((r) => setTimeout(r, 25)); }
test('AC1: boot resumes a waiting-quota item whose reset has passed, without a hold', { timeout: 180_000 }, async () => {
  const { config, ledger, works: [w] } = await firstLife(1);
  const old = interrupted(ledger, w, iso(-10 * MIN));
  const { factory, since } = restart(config);
  const fresh = newRunOf(factory, since, w);
  assert.ok(fresh, 'the item is dispatched at boot');
  assert.equal(factory.quotaHold, null);
  assert.equal(after(factory, since, 'factory.quota.held').length, 0);
  await factory.idle();
  assert.equal(resumedFrom(factory, fresh), old);
  assert.equal(supersededBy(factory, old), fresh);
});
test('AC2: boot restores a hold until a future reset, then releases it and resumes the item', { timeout: 180_000 }, async () => {
  const { config, ledger, works: [w] } = await firstLife(1);
  const resetAt = iso(2_000);
  const old = interrupted(ledger, w, resetAt);
  const { factory, since } = restart(config);
  assert.deepEqual(untils(after(factory, since, 'factory.quota.held')), [resetAt]);
  assert.equal(factory.quotaHold, resetAt);
  assert.equal(newRunOf(factory, since, w), undefined, 'nothing is dispatched before the reset');
  await waitFor(() => after(factory, since, 'factory.quota.released').length > 0);
  const released = after(factory, since, 'factory.quota.released')[0];
  assert.equal(released?.actor, 'factory');
  assert.ok(Date.parse(released.ts) >= Date.parse(resetAt));
  await factory.idle();
  const fresh = newRunOf(factory, since, w)!;
  assert.equal(resumedFrom(factory, fresh), old);
  assert.equal(supersededBy(factory, old), fresh);
});
test('AC3: recovered items share one hold until the latest reset', { timeout: 240_000 }, async () => {
  const { config, ledger, works: [early, late] } = await firstLife(2);
  interrupted(ledger, early, iso(-8 * MIN));
  const latest = iso(2_000);
  interrupted(ledger, late, latest);
  const { factory, since } = restart(config);
  assert.deepEqual(untils(after(factory, since, 'factory.quota.held')), [latest], 'exactly one hold');
  assert.equal(factory.quotaHold, latest);
  assert.equal(after(factory, since, 'work.dispatched').length, 0, 'neither item dispatches before the latest reset');
  await waitFor(() => after(factory, since, 'factory.quota.released').length > 0);
  await factory.idle();
  assert.deepEqual(after(factory, since, 'work.dispatched').map(dispatchedWork).sort(), [early, late].sort());
});
test('AC4: recovered items dispatch in run.failed seq order, before later work, within maxParallelRuns', { timeout: 300_000 }, async () => {
  const { config, ledger, works } = await firstLife(3);
  const byId = [...works].sort();
  const order = [[byId[1], byId[2], byId[0]], [byId[2], byId[0], byId[1]]].find((c) => c.join() !== works.join())!;
  for (const w of order) interrupted(ledger, w, iso(-5 * MIN));
  const { factory, since, peak } = restart(config, 2);
  assert.equal(after(factory, since, 'factory.quota.held').length, 0);
  const later = await factory.submitWork({ title: 'later', request: REQUEST, mode: 'request' });
  await factory.idle();
  assert.deepEqual(after(factory, since, 'work.dispatched').map(dispatchedWork), [...order, later]);
  assert.ok(peak() <= 2, `at most maxParallelRuns active (peak ${peak()})`);
});
test('AC5: an orphaned hold whose until has passed is released at boot, before recovered runs start', { timeout: 180_000 }, async () => {
  const { config, ledger, works: [w] } = await firstLife(1);
  ledger.append({ stream: 'factory', type: 'factory.quota.held', actor: 'factory', payload: { until: iso(-20 * MIN), runId: 'run_gone', workId: w, queued: [w] } });
  interrupted(ledger, w, iso(-20 * MIN));
  const { factory, since } = restart(config);
  const released = after(factory, since, 'factory.quota.released');
  assert.deepEqual(released.map((e) => e.actor), ['factory']);
  const dispatched = after(factory, since, 'work.dispatched')[0];
  assert.ok(dispatched && released[0].seq < dispatched.seq, 'released before the recovered run starts');
  assert.equal(factory.quotaHold, null);
  await factory.idle();
});
test('AC6: a waiting-quota item with no resumable run is left alone and reported, others still recover', { timeout: 240_000 }, async () => {
  const { config, ledger, works: [noRuns, otherFailure, ok] } = await firstLife(3);
  ledger.append({ stream: `work:${noRuns}`, type: 'work.finished', actor: 'factory', payload: { status: 'waiting-quota' } });
  interrupted(ledger, otherFailure, null);
  interrupted(ledger, ok, iso(-MIN));
  const { factory, since } = restart(config);
  await factory.idle();
  assert.deepEqual(after(factory, since, 'work.dispatched').map(dispatchedWork), [ok]);
  for (const w of [noRuns, otherFailure]) {
    assert.equal(factory.projector.state.works[w].status, 'waiting-quota');
    const said = after(factory, since, 'work.message').filter((e) => e.stream === `work:${w}`).map((e) => (e.payload as { text: string }).text).join('\n');
    assert.match(said, /can.?t be resumed automatically|cannot be resumed automatically/i);
    assert.ok(said.includes(w) || said.includes(factory.projector.state.works[w].title), `names the item: ${said}`);
  }
});
test('AC7: operator resume of a usage-limit run lifts the whole hold and does not dispatch the item twice', { timeout: 300_000 }, async () => {
  const { config, ledger, works: [x, y] } = await firstLife(2);
  const old = interrupted(ledger, x, iso(30 * MIN));
  interrupted(ledger, y, iso(30 * MIN));
  const { factory, since } = restart(config);
  const { runId } = await factory.resumeRun(old);
  assert.equal(supersededBy(factory, old), runId);
  const released = after(factory, since, 'factory.quota.released');
  assert.deepEqual(released.map((e) => e.actor), ['user']);
  assert.equal(factory.quotaHold, null);
  await factory.idle();
  assert.equal(resumedFrom(factory, runId), old);
  assert.deepEqual(after(factory, since, 'work.dispatched').map(dispatchedWork).sort(), [x, y].sort(), 'x once, and y dispatched after the hold lifted');
});
test('AC7: operator resume of a usage-limit run with no hold in force starts a resumed run', { timeout: 180_000 }, async () => {
  const { config, works: [w] } = await firstLife(1);
  const { factory, since } = restart(config);
  const old = interrupted(factory.deps.ledger, w, iso(-MIN));
  const { runId } = await factory.resumeRun(old);
  await factory.idle();
  assert.equal(resumedFrom(factory, runId), old);
  assert.equal(supersededBy(factory, old), runId);
  assert.equal(after(factory, since, 'factory.quota.released').length, 0);
});
test('AC8: resume refusals for usage-limit and other failed runs', { timeout: 180_000 }, async () => {
  const { config, works: [a, b, c] } = await firstLife(3);
  const { factory } = restart(config);
  const { ledger } = factory.deps;
  const superseded = interrupted(ledger, a, iso(-MIN));
  ledger.append({ stream: runStream(superseded), type: 'run.superseded', actor: 'factory', payload: { byRunId: 'run_elsewhere' } });
  const plainFailure = interrupted(ledger, b, null);
  const busy = interrupted(ledger, c, iso(-MIN));
  ledger.append({ stream: `work:${c}`, type: 'work.dispatched', actor: 'agent:supervisor', payload: { runId: 'run_quotaactive' } });
  ledger.append({ stream: runStream('run_quotaactive'), type: 'run.started', actor: 'factory', payload: { workId: c, title: 'active', track: 'S', stages: [] } });
  const count = ledger.all().length;
  await assert.rejects(factory.resumeRun('run_doesnotexist'), (e: Status) => e.status === 404);
  await assert.rejects(factory.resumeRun(plainFailure), (e: Status) => e.status === 400);
  await assert.rejects(factory.resumeRun(superseded), (e: Status) => e.status === 409);
  await assert.rejects(factory.resumeRun(busy), (e: Status) => e.status === 409 && /active run/i.test(e.message));
  assert.equal(ledger.all().length, count);
});
test('AC9: no recovery when the ledger chain is broken', { timeout: 120_000 }, async () => {
  const { config, ledger, works: [w] } = await firstLife(1);
  interrupted(ledger, w, iso(-MIN));
  const db = new DatabaseSync(join(config.home, 'ledger.db'));
  db.exec("DROP TRIGGER events_no_update; UPDATE events SET payload = '{\"tampered\":true}' WHERE seq = 1;");
  db.close();
  const { factory, boot, since } = restart(config);
  await factory.idle();
  assert.deepEqual([boot.chainOk, factory.readOnly], [false, true]);
  assert.equal(after(factory, since, 'work.dispatched').length, 0);
  assert.equal(after(factory, since, 'factory.quota.held').length + after(factory, since, 'factory.quota.released').length, 0);
});
