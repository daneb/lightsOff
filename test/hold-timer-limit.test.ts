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
import * as quota from '../src/agents/quota.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';

const ROOT = join(import.meta.dirname, '..');
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nNon-goals: transliteration.';
const LIMIT = 2_147_483_647;
const FORTY_DAYS_MS = 40 * 24 * 3_600_000;
const THIRTY_MIN_MS = 30 * 60_000;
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

async function heldFactory(holdMs: number) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-holdlimit-'));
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
  const resetAt = new Date(Date.now() + holdMs).toISOString();
  const runId = 'run_holdlimit1';
  const error = "You've hit your 5-hour limit · resets 3am (UTC)";
  ledger.append({ stream: `work:${w}`, type: 'work.dispatched', actor: 'agent:supervisor', payload: { runId } });
  ledger.append({ stream: runStream(runId), type: 'run.started', actor: 'factory', payload: { workId: w, title: 'interrupted', track: 'S', stages: [] } });
  ledger.append({ stream: runStream(runId), type: 'run.failed', actor: 'factory', payload: { error, usageLimit: { resetAt, stated: '3am (UTC)' } } });
  ledger.append({ stream: runStream(runId), type: 'run.completed', actor: 'factory', payload: { status: 'failed', reason: error } });
  ledger.append({ stream: `work:${w}`, type: 'work.finished', actor: 'factory', payload: { status: 'waiting-quota', runId } });
  ledger.close();
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  const since = factory.deps.ledger.head.seq;
  const t0 = Date.now();
  const { captured } = capturingTimers(() => factory.boot());
  return { factory, since, w, resetAt, until: Date.parse(resetAt), captured, t0, t1: Date.now() };
}

const after = (f: Factory, since: number, type: string): LedgerEvent[] => f.deps.ledger.all().filter((e) => e.seq > since && e.type === type);

test('AC4: quota exports MAX_TIMER_MS as 2_147_483_647', { timeout: 10_000 }, () => {
  assert.equal(quota.MAX_TIMER_MS, LIMIT);
});

test('AC1: a hold ending 40 days out arms the timer for exactly MAX_TIMER_MS', { timeout: 60_000 }, async () => {
  const { factory, since, resetAt, captured } = await heldFactory(FORTY_DAYS_MS);
  assert.equal(captured.length, 1, 'boot schedules one hold timer');
  assert.equal(captured[0].ms, LIMIT, `hold delay ${captured[0].ms} is capped at MAX_TIMER_MS`);
  assert.equal(factory.quotaHold, resetAt, 'the hold is the reset time');
  assert.equal(after(factory, since, 'factory.quota.released').length, 0, 'no release event');
  factory.deps.ledger.close();
});

test('AC2: a capped timer firing before the reset keeps the hold and re-arms once for at most MAX_TIMER_MS', { timeout: 60_000 }, async () => {
  const { factory, since, w, captured } = await heldFactory(FORTY_DAYS_MS);
  assert.equal(captured.length, 1, 'boot schedules one hold timer');
  assert.equal(captured[0].ms, LIMIT, 'boot delay is capped');
  const fired = capturingTimers(() => captured[0].fn());
  assert.notEqual(factory.quotaHold, null, 'the hold stays in force');
  assert.equal(after(factory, since, 'factory.quota.released').length, 0, 'no release event');
  assert.equal(after(factory, since, 'work.dispatched').filter((e) => e.stream === `work:${w}`).length, 0, 'no queued work dispatched');
  assert.equal(fired.captured.length, 1, 'exactly one new hold timer');
  assert.equal(fired.captured[0].ms, LIMIT, `re-armed delay ${fired.captured[0].ms} is capped at MAX_TIMER_MS`);
  factory.deps.ledger.close();
});

test('AC3: a 30-minute hold arms the timer for the time left', { timeout: 60_000 }, async () => {
  const { factory, until, captured, t0, t1 } = await heldFactory(THIRTY_MIN_MS);
  assert.equal(captured.length, 1, 'boot schedules one hold timer');
  assert.ok(captured[0].ms <= THIRTY_MIN_MS, 'at most 30 minutes');
  assert.ok(captured[0].ms >= until - t1 && captured[0].ms <= until - t0, `delay ${captured[0].ms} is the time left`);
  assert.ok(captured[0].ms < LIMIT, 'below MAX_TIMER_MS');
  assert.notEqual(factory.quotaHold, null, 'the hold is in force');
  factory.deps.ledger.close();
});
