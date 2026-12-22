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
import type { LedgerEvent } from '../src/core/ledger.ts';

const ROOT = join(import.meta.dirname, '..');
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nNon-goals: transliteration.';
const HOLD_MS = 3_000;
const realSetTimeout = globalThis.setTimeout;
type Captured = { fn: () => void; ms: number };

/** Run `act` with a global setTimeout that captures long timers (the hold) instead of scheduling them. */
function capturingTimers<T>(act: () => T): { result: T; captured: Captured[] } {
  const captured: Captured[] = [];
  const fake = ((fn: () => void, ms = 0) => {
    if (ms <= 1_000) return realSetTimeout(fn, ms);
    captured.push({ fn, ms });
    return { unref() { return this; }, ref() { return this; }, hasRef: () => false };
  }) as unknown as typeof setTimeout;
  globalThis.setTimeout = fake;
  try {
    return { result: act(), captured };
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
}

async function heldFactory() {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-holdtimer-'));
  const repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const first = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  first.boot();
  first.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await first.setupAnswer(a);
  const w = await first.submitWork({ title: 'held item', request: REQUEST, mode: 'request', grants: ['src/slugify.js'] });
  await first.idle();
  const ledger = first.deps.ledger;
  const resetAt = new Date(Date.now() + HOLD_MS).toISOString();
  const runId = 'run_holdtimer1';
  const error = "You've hit your 5-hour limit · resets 3am (UTC)";
  ledger.append({ stream: `work:${w}`, type: 'work.dispatched', actor: 'agent:supervisor', payload: { runId } });
  ledger.append({ stream: runStream(runId), type: 'run.started', actor: 'factory', payload: { workId: w, title: 'interrupted', track: 'S', stages: [] } });
  ledger.append({ stream: runStream(runId), type: 'run.failed', actor: 'factory', payload: { error, usageLimit: { resetAt, stated: '3am (UTC)' } } });
  ledger.append({ stream: runStream(runId), type: 'run.completed', actor: 'factory', payload: { status: 'failed', reason: error } });
  ledger.append({ stream: `work:${w}`, type: 'work.finished', actor: 'factory', payload: { status: 'waiting-quota', runId } });
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  const since = factory.deps.ledger.head.seq;
  const { captured } = capturingTimers(() => factory.boot());
  return { factory, since, w, resetAt, until: Date.parse(resetAt), captured };
}

const after = (f: Factory, since: number, type: string): LedgerEvent[] => f.deps.ledger.all().filter((e) => e.seq > since && e.type === type);

/** Fire a captured hold timer early and return the timers it re-armed plus the window in which it ran. */
function fireEarly(timer: Captured) {
  const t0 = Date.now();
  const { captured } = capturingTimers(() => timer.fn());
  return { captured, t0, t1: Date.now() };
}

test('AC1: a hold timer that fires before the reset time keeps the hold and re-arms for the time left, repeatedly', { timeout: 120_000 }, async () => {
  const { factory, since, w, resetAt, until, captured } = await heldFactory();
  assert.equal(captured.length, 1, 'boot schedules one hold timer');

  const first = fireEarly(captured[0]);
  assert.ok(first.t1 < until, 'the timer fired before the reset time');
  assert.equal(factory.quotaHold, resetAt, 'the hold stays in force');
  assert.equal(after(factory, since, 'factory.quota.released').length, 0, 'no release event');
  assert.equal(after(factory, since, 'work.dispatched').filter((e) => e.stream === `work:${w}`).length, 0, 'no queued work dispatched');
  assert.equal(first.captured.length, 1, 'a new hold timer is scheduled');
  assert.ok(first.captured[0].ms >= until - first.t1 && first.captured[0].ms <= until - first.t0, `re-armed delay ${first.captured[0].ms} equals the time left`);

  const second = fireEarly(first.captured[0]);
  assert.ok(second.t1 < until, 'the re-armed timer also fired early');
  assert.equal(factory.quotaHold, resetAt, 'the hold is still in force');
  assert.equal(after(factory, since, 'factory.quota.released').length, 0, 'still no release event');
  assert.equal(second.captured.length, 1, 're-armed again');
  assert.ok(second.captured[0].ms >= until - second.t1 && second.captured[0].ms <= until - second.t0, `re-armed delay ${second.captured[0].ms} equals the time left`);
  factory.releaseQuotaHold();
  await factory.idle();
});

test('AC2: a re-armed hold timer firing at or after the reset time releases once and resumes dispatch', { timeout: 120_000 }, async () => {
  const { factory, since, w, until, captured } = await heldFactory();
  const early = fireEarly(captured[0]);
  assert.equal(after(factory, since, 'factory.quota.released').length, 0, 'early fire does not release');
  assert.equal(early.captured.length, 1, 'early fire re-arms the hold timer');
  await new Promise((r) => realSetTimeout(r, Math.max(0, until - Date.now()) + 20));

  const late = capturingTimers(() => early.captured[0].fn());
  await factory.idle();

  const released = after(factory, since, 'factory.quota.released');
  assert.equal(released.length, 1, 'exactly one release');
  assert.equal(released[0].actor, 'factory');
  assert.deepEqual((released[0].payload as { queued: string[] }).queued, [w]);
  assert.ok(Date.parse(released[0].ts) >= until, 'released at or after the reset time');
  assert.equal(factory.quotaHold, null);
  assert.equal(after(factory, since, 'work.dispatched').filter((e) => e.stream === `work:${w}`).length, 1, 'the queued work is dispatched');
  assert.equal(late.captured.length, 0, 'no further hold timer is scheduled');
});
