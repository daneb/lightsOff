import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { Driver, DriverRequest } from '../src/drivers/types.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { buildApp } from '../src/server/main.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';

const ROOT = join(import.meta.dirname, '..');
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.';
const T = { timeout: 60_000 };
const MIN = 60_000;
const BILLING = "You can't use your Claude subscription right now: your payment is past due";
const LIMIT = "You've hit your 5-hour limit · resets 3am (Africa/Johannesburg)";
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
type Kind = 'billing' | 'limit';
type Held = Factory & { quotaHoldKind: Kind | null };

async function setup(driver: Driver = new MockDriver(0)) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-holdkind-'));
  const repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: driver })) as Held;
  factory.boot();
  factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  assert.equal(factory.projector.state.setup.status, 'verified');
  return { factory, config };
}
function failingOnce(error: string): Driver {
  const mock = new MockDriver(0);
  let calls = 0;
  return { name: 'mock', probe: () => mock.probe(), run: async (req: DriverRequest) => (req.contract.role === 'spec-writer' && calls++ === 0 ? { ok: false, rawText: '', error, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 } } : mock.run(req)) };
}
async function liveStop(error: string) {
  const { factory, config } = await setup(failingOnce(error));
  await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  const until = Date.now() + 15_000;
  while (!factory.quotaHold && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  assert.ok(factory.quotaHold, 'the factory holds its queue');
  return { factory, config };
}
async function stateOf(factory: Factory, config: FactoryConfig): Promise<Record<string, unknown>> {
  const server = buildApp(factory, config);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method: 'GET', path: '/api/state', headers: { host: `127.0.0.1:${config.server.port}` }, timeout: 5_000 }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c)).on('end', () => resolve(JSON.parse(data)));
      });
      req.on('timeout', () => req.destroy(new Error('request timed out'))).on('error', reject).end();
    });
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}
async function close(factory: Factory) {
  factory.releaseQuotaHold();
  await factory.idle(30_000);
  factory.deps.ledger.close();
}
const held = (f: Factory): LedgerEvent[] => f.deps.ledger.stream('factory').filter((e) => e.type === 'factory.quota.held');
let copies = 0;
function stopped(f: Factory, workId: string, resetAt: string, kind: Kind) {
  const runId = `run_holdkind${++copies}`;
  const usageLimit = kind === 'billing' ? { resetAt, stated: null, kind } : { resetAt, stated: '3am (UTC)' };
  f.deps.ledger.append({ stream: `work:${workId}`, type: 'work.dispatched', actor: 'agent:supervisor', payload: { runId } });
  f.deps.ledger.append({ stream: runStream(runId), type: 'run.started', actor: 'factory', payload: { workId, title: 'interrupted', track: 'S', stages: [] } });
  f.deps.ledger.append({ stream: runStream(runId), type: 'run.failed', actor: 'factory', payload: { error: kind === 'billing' ? BILLING : LIMIT, usageLimit } });
  f.deps.ledger.append({ stream: runStream(runId), type: 'run.completed', actor: 'factory', payload: { status: 'failed', reason: 'stopped' } });
  f.deps.ledger.append({ stream: `work:${workId}`, type: 'work.finished', actor: 'factory', payload: { status: 'waiting-quota', runId } });
}
async function bootWith(stops: [Kind, number][]) {
  const { factory: first, config } = await setup();
  const works: string[] = [];
  for (let i = 0; i < stops.length; i++) works.push(await first.submitWork({ title: 'held', request: REQUEST, mode: 'request', grants: ['src/slugify.js'] }));
  await first.idle(15_000);
  stops.forEach(([kind, offset], i) => stopped(first, works[i], iso(offset), kind));
  first.deps.ledger.close();
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) })) as Held;
  factory.boot();
  return { factory, config };
}

test('AC1: a billing stop holds the queue with kind billing, in the getter, the held event and /api/state', T, async () => {
  const { factory, config } = await liveStop(BILLING);
  assert.equal(factory.quotaHoldKind, 'billing');
  assert.equal((held(factory).at(-1)?.payload as { kind?: string }).kind, 'billing');
  const state = await stateOf(factory, config);
  assert.deepEqual([state.quotaHold, state.quotaHoldKind], [factory.quotaHold, 'billing']);
  await close(factory);
});
test('AC2: a usage-limit stop holds the queue with kind limit and a held event without kind', T, async () => {
  const { factory, config } = await liveStop(LIMIT);
  assert.equal(factory.quotaHoldKind, 'limit');
  assert.deepEqual(Object.keys(held(factory).at(-1)!.payload as object).sort(), ['queued', 'runId', 'until', 'workId']);
  assert.equal((await stateOf(factory, config)).quotaHoldKind, 'limit');
  await close(factory);
});
test('AC3: a factory that never held its queue has no hold kind, and /api/state reports quotaHoldKind null', T, async () => {
  const { factory, config } = await setup();
  assert.deepEqual([factory.quotaHold, factory.quotaHoldKind], [null, null]);
  const state = await stateOf(factory, config);
  assert.deepEqual(['quotaHoldKind' in state, state.quotaHoldKind], [true, null]);
  await close(factory);
});
test('AC3: releasing a billing hold clears its kind', T, async () => {
  const { factory, config } = await bootWith([['billing', 30 * MIN]]);
  assert.equal(factory.releaseQuotaHold(), true);
  assert.deepEqual([factory.quotaHold, factory.quotaHoldKind], [null, null]);
  assert.equal((await stateOf(factory, config)).quotaHoldKind, null);
  await close(factory);
});
test('AC4: booting during a billing hold restores kind billing', T, async () => {
  const { factory } = await bootWith([['billing', 30 * MIN]]);
  assert.ok(factory.quotaHold);
  assert.equal(factory.quotaHoldKind, 'billing');
  await close(factory);
});
test('AC4: booting during a usage-limit hold restores kind limit', T, async () => {
  const { factory } = await bootWith([['limit', 30 * MIN]]);
  assert.ok(factory.quotaHold);
  assert.equal(factory.quotaHoldKind, 'limit');
  await close(factory);
});
test('AC5: billing then a later limit reset at boot gives kind limit', T, async () => {
  const { factory } = await bootWith([['billing', 20 * MIN], ['limit', 40 * MIN]]);
  assert.equal(factory.quotaHoldKind, 'limit');
  await close(factory);
});
test('AC5: limit then a later billing reset at boot gives kind billing', T, async () => {
  const { factory } = await bootWith([['limit', 20 * MIN], ['billing', 40 * MIN]]);
  assert.equal(factory.quotaHoldKind, 'billing');
  await close(factory);
});
test('AC5: billing with the later reset wins over a following earlier limit', T, async () => {
  const { factory } = await bootWith([['billing', 40 * MIN], ['limit', 20 * MIN]]);
  assert.equal(factory.quotaHoldKind, 'billing');
  assert.equal(held(factory).length, 1, 'the earlier reset adds no held event');
  await close(factory);
});
test('AC5: limit with the later reset wins over a following earlier billing', T, async () => {
  const { factory } = await bootWith([['limit', 40 * MIN], ['billing', 20 * MIN]]);
  assert.equal(factory.quotaHoldKind, 'limit');
  await close(factory);
});

/** A usage-limit message whose stated reset (in UTC) is about `minutes` from now. */
function limitIn(minutes: number) {
  const d = new Date(Date.now() + minutes * MIN), h = d.getUTCHours();
  return `You've hit your usage limit · resets ${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, '0')}${h < 12 ? 'am' : 'pm'} (UTC)`;
}
async function waitFor(cond: () => boolean) {
  const until = Date.now() + 15_000;
  while (!cond()) {
    assert.ok(Date.now() < until, 'timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}
/** Two runs at once: the first stops with `first`; the second stops with `second` once the first one's hold is in force. */
async function overlap(first: string, second: string) {
  const mock = new MockDriver(0);
  const fail = (error: string) => ({ ok: false, rawText: '', error, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 } });
  let calls = 0;
  let current: Factory | undefined;
  const { factory } = await setup({ name: 'mock', probe: () => mock.probe(), run: async (req: DriverRequest) => {
    if (req.contract.role !== 'spec-writer' || calls >= 2) return mock.run(req);
    if (++calls === 1) { await waitFor(() => calls >= 2); return fail(first); }
    await waitFor(() => !!current?.quotaHold);
    return fail(second);
  } });
  current = factory;
  await Promise.all(['one', 'two'].map((title) => factory.submitWork({ title, request: REQUEST, mode: 'request' })));
  await waitFor(() => Object.values(factory.projector.state.works).every((w) => w.status === 'waiting-quota'));
  return factory;
}
test('a second stop with an earlier reset leaves the kind of the hold in force', T, async () => {
  const factory = await overlap(limitIn(120), BILLING);
  assert.deepEqual([held(factory).length, factory.quotaHoldKind], [1, 'limit']);
  await close(factory);
});
test('a second stop with a later reset replaces the hold and its kind', T, async () => {
  const factory = await overlap(BILLING, limitIn(120));
  assert.deepEqual([held(factory).length, factory.quotaHoldKind], [2, 'limit']);
  assert.equal('kind' in (held(factory)[1].payload as object), false);
  await close(factory);
});
