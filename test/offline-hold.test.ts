import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { Driver, DriverRequest } from '../src/drivers/types.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { OFFLINE_HOLD_MS } from '../src/agents/quota.ts';
import { anyReachable } from '../src/agents/online.ts';
import { holdBanner } from '../web/src/hold.ts';

const ROOT = join(import.meta.dirname, '..');
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nNon-goals: transliteration.';
const [T, Q] = [{ timeout: 60_000 }, { timeout: 10_000 }];
const NET = 'connect ECONNREFUSED api.anthropic.com';
const [realSetTimeout, realNow] = [globalThis.setTimeout, Date.now];
type Held = Factory & { quotaHoldKind: string | null };
const tick = (ms = 50) => new Promise((r) => realSetTimeout(r, ms));
const near = (iso: string | null, at: number) => !!iso && Math.abs(Date.parse(iso) - at) < 30_000;
const listen = () => new Promise<Server>((r) => { const s = createServer((c) => c.destroy()); s.listen(0, '127.0.0.1', () => r(s)); });
const portOf = (s: Server) => (s.address() as { port: number }).port;
const shut = (s: Server) => new Promise<void>((r) => s.close(() => r()));
const connections = (s: Server) => new Promise<number>((r) => s.getConnections((_e, n) => r(n)));
test('AC1: anyReachable is true when one of two local hosts accepts on the port, and closes its sockets', Q, async (t) => {
  const open = await listen();
  t.after(() => shut(open));
  assert.equal(await anyReachable(['127.0.0.1', '127.0.0.1'], { port: portOf(open), timeoutMs: 1_000 }), true);
  await tick(100);
  assert.equal(await connections(open), 0);
});
test('AC1: anyReachable is false when no given port accepts a connection', Q, async () => {
  const closed = await listen(), port = portOf(closed);
  await shut(closed);
  assert.equal(await anyReachable(['127.0.0.1', '127.0.0.1'], { port, timeoutMs: 1_000 }), false);
});
test('AC1: anyReachable is false for an empty host list', Q, async () => {
  assert.equal(await anyReachable([], { port: 1, timeoutMs: 500 }), false);
});
async function setup(driver: Driver = new MockDriver(0)) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-offline-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: driver })) as Held;
  factory.boot();
  factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  return { factory, config };
}
function failingOnce(error: string, before: () => void = () => {}): Driver {
  const mock = new MockDriver(0);
  let calls = 0;
  const fail = { ok: false, rawText: '', error, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 } };
  return { name: 'mock', probe: () => mock.probe(), run: async (req: DriverRequest) => (req.contract.role === 'spec-writer' && calls++ === 0 ? (before(), fail) : mock.run(req)) };
}
async function poll(done: () => boolean) { for (const until = realNow() + 15_000; !done() && realNow() < until;) await tick(); }
async function close(f: Factory) { f.releaseQuotaHold(); await f.idle(30_000); f.deps.ledger.close(); }
const firstRun = (f: Factory, workId: string) => f.projector.state.runs[f.projector.state.works[workId].runIds[0]];

test('AC2: a non-limit stage failure while offline becomes an offline hold, and the work finishes after release', T, async () => {
  const { factory } = await setup(failingOnce(NET));
  factory.deps.online = async () => false;
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await poll(() => !!factory.quotaHold);
  assert.ok(near(factory.quotaHold, Date.now() + OFFLINE_HOLD_MS), `reset ${factory.quotaHold} is about 5 minutes ahead`);
  assert.deepEqual([factory.quotaHoldKind, factory.projector.state.works[workId].status, firstRun(factory, workId).status], ['offline', 'waiting-quota', 'interrupted']);
  factory.deps.online = async () => true;
  assert.equal(factory.releaseQuotaHold(), true);
  await factory.idle(30_000);
  assert.equal(factory.projector.state.works[workId].status, 'done');
  await close(factory);
});
test('AC3: the same failure while online is a plain failure with no hold', T, async () => {
  const { factory } = await setup(failingOnce(NET));
  factory.deps.online = async () => true;
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await factory.idle(30_000);
  assert.deepEqual([firstRun(factory, workId).status, factory.quotaHold], ['failed', null]);
  await close(factory);
});
test('AC4: a usage-limit error keeps its own reset time and kind even when offline', T, async () => {
  const { factory } = await setup(failingOnce("You've hit your usage limit · resets 3am (UTC)"));
  factory.deps.online = async () => false;
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await poll(() => !!factory.quotaHold);
  const limit = firstRun(factory, workId).usageLimit;
  assert.deepEqual([factory.quotaHold, limit?.stated, factory.quotaHoldKind === 'offline'], [limit?.resetAt, '3am (UTC)', false]);
  await close(factory);
});
test('AC9: a cancelled run never checks the connection and gets no offline hold', T, async () => {
  let [checks, factory] = [0, undefined as unknown as Held];
  const cancel = () => { factory.cancelRun(Object.values(factory.projector.state.runs).find((r) => r.status === 'running')!.id); };
  ({ factory } = await setup(failingOnce(NET, cancel)));
  factory.deps.online = async () => { checks++; return false; };
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await factory.idle(30_000);
  assert.deepEqual([checks, firstRun(factory, workId).status, factory.quotaHold], [0, 'cancelled', null]);
  await close(factory);
});
// A factory booted on a ledger with one work item under an offline hold 25s ahead; long timers are captured, not scheduled.
async function offlineHeld(t: { after: (fn: () => Promise<void>) => void }) {
  const { factory: first, config } = await setup();
  const w = await first.submitWork({ title: 'held', request: REQUEST, mode: 'request', grants: ['src/slugify.js'] });
  await first.idle(15_000);
  const [runId, resetAt] = ['run_offlinehold1', new Date(Date.now() + 25_000).toISOString()];
  const [L, run, work] = [first.deps.ledger, runStream(runId), `work:${w}`];
  L.append({ stream: work, type: 'work.dispatched', actor: 'agent:supervisor', payload: { runId } });
  L.append({ stream: run, type: 'run.started', actor: 'factory', payload: { workId: w, title: 'interrupted', track: 'S', stages: [] } });
  L.append({ stream: run, type: 'run.failed', actor: 'factory', payload: { error: 'ECONNRESET', usageLimit: { resetAt, stated: null, kind: 'offline' } } });
  L.append({ stream: run, type: 'run.completed', actor: 'factory', payload: { status: 'failed', reason: 'ECONNRESET' } });
  L.append({ stream: work, type: 'work.finished', actor: 'factory', payload: { status: 'waiting-quota', runId } });
  L.close();
  const timers: (() => void)[] = [];
  const fake = { unref() { return this; }, ref() { return this; }, hasRef: () => false };
  globalThis.setTimeout = ((fn: () => void, ms = 0) => (ms <= 1_000 ? realSetTimeout(fn, ms) : (timers.push(fn), fake))) as unknown as typeof setTimeout;
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) })) as Held;
  t.after(async () => { globalThis.setTimeout = realSetTimeout; Date.now = realNow; await close(factory); });
  const before = factory.deps.ledger.head.seq;
  factory.boot();
  const since = factory.deps.ledger.head.seq;
  const count = (type: string, from = since) => factory.deps.ledger.all().filter((e) => e.seq > from && e.type === type && (type !== 'work.dispatched' || e.stream === work)).length;
  const fire = () => { Date.now = () => realNow() + OFFLINE_HOLD_MS + 60_000; try { timers.at(-1)!(); } finally { Date.now = realNow; } };
  return { factory, before, count, fire, dispatched: () => poll(() => count('work.dispatched') > 0) };
}
test('AC8: an offline hold is restored by boot with kind offline', T, async (t) => {
  const h = await offlineHeld(t);
  assert.deepEqual([!!h.factory.quotaHold, h.factory.quotaHoldKind], [true, 'offline']);
  assert.equal(h.count('factory.quota.held', h.before), 1, 'boot writes its own held event');
});
test('AC5: the offline timer extends the hold while offline, then resumes at the first online check', T, async (t) => {
  const h = await offlineHeld(t);
  h.factory.deps.online = async () => false;
  h.fire();
  await tick();
  assert.equal(h.factory.quotaHoldKind, 'offline');
  assert.ok(near(h.factory.quotaHold, Date.now() + OFFLINE_HOLD_MS), `extended to ${h.factory.quotaHold}`);
  assert.equal(h.count('factory.quota.held'), 0, 'no held event for the extension');
  assert.equal(h.count('work.dispatched'), 0, 'nothing starts');
  h.factory.deps.online = async () => true;
  h.fire();
  await h.dispatched();
  assert.deepEqual([h.count('work.dispatched'), h.factory.quotaHold], [1, null]);
});
test('AC6: an online check that throws ends the hold and the work starts', T, async (t) => {
  const h = await offlineHeld(t);
  h.factory.deps.online = async () => { throw new Error('probe broke'); };
  h.fire();
  await h.dispatched();
  assert.deepEqual([h.count('work.dispatched'), h.factory.quotaHold], [1, null]);
});
for (const late of [true, false]) test(`AC7: a manual release while the check is pending starts the work once; a late ${late} changes nothing`, T, async (t) => {
  const h = await offlineHeld(t);
  let answer!: (online: boolean) => void;
  h.factory.deps.online = () => new Promise<boolean>((r) => { answer = r; });
  h.fire();
  assert.equal(h.factory.releaseQuotaHold(), true);
  answer(late);
  await h.dispatched();
  await tick(200);
  assert.deepEqual([h.count('work.dispatched'), h.factory.quotaHold], [1, null], 'started exactly once, and the hold stays released');
  assert.equal(h.count('factory.quota.released'), 1, 'the late answer releases nothing');
});
test('AC10: holdBanner for offline says there is no internet connection', Q, () => {
  assert.deepEqual(holdBanner('offline' as Parameters<typeof holdBanner>[0], '10:30'), { title: 'Paused: no internet connection.', text: 'The factory checks again at 10:30 and carries on by itself.' });
});
test('AC10: holdBanner texts for billing, sign-in, limit, null and undefined are unchanged', Q, () => {
  assert.equal(holdBanner('billing', '10:30').text, 'Usually a payment is past due. The factory tries again at 10:30.');
  assert.equal(holdBanner('sign-in', '10:30').title, 'Paused: the Claude sign-in has expired.');
  assert.deepEqual(holdBanner('limit', '10:30'), { title: 'Paused: driver usage limit.', text: 'Queued work starts again at 10:30.' });
  assert.deepEqual([holdBanner(null, '10:30'), holdBanner(undefined, '10:30')], [holdBanner('limit', '10:30'), holdBanner('limit', '10:30')]);
});
