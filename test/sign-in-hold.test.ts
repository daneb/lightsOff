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
import type { Driver, DriverRequest } from '../src/drivers/types.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { FALLBACK_HOLD_MS, RESET_SLACK_MS, usageLimit } from '../src/agents/quota.ts';
import { holdBanner } from '../web/src/hold.ts';

const ROOT = join(import.meta.dirname, '..');
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.';
const T = { timeout: 60_000 };
const Q = { timeout: 10_000 };
const NOW = new Date('2026-12-13T21:44:00Z');
const SIGN_IN = 'Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.';
const SIGN_IN_HOLD = { resetAt: new Date(NOW.getTime() + FALLBACK_HOLD_MS).toISOString(), stated: null, kind: 'sign-in' };
type Held = Factory & { quotaHoldKind: string | null };

test('AC1: the exact expired-sign-in message is a 30-minute sign-in hold', Q, () => {
  assert.deepEqual(usageLimit(SIGN_IN, NOW), SIGN_IN_HOLD);
});
test('AC1: the expired-sign-in message wrapped in a stage error is a sign-in hold', Q, () => {
  assert.deepEqual(usageLimit(`slice S1: test stage failed (${SIGN_IN})`, NOW), SIGN_IN_HOLD);
});
test('AC1: "OAuth token has expired" is a sign-in hold', Q, () => {
  assert.deepEqual(usageLimit('OAuth token has expired', NOW), SIGN_IN_HOLD);
});
test('AC1: the sign-in message in upper case is a sign-in hold', Q, () => {
  assert.deepEqual(usageLimit('OAUTH ACCESS TOKEN HAS EXPIRED', NOW), SIGN_IN_HOLD);
});
test('AC1: "401 invalid API key" is not a hold', Q, () => {
  assert.equal(usageLimit('401 invalid API key', NOW), null);
});
test('AC1: "the token has expired" is not a hold', Q, () => {
  assert.equal(usageLimit('the token has expired', NOW), null);
});
test('AC1: a usage-limit message is unchanged and has no kind', Q, () => {
  const result = usageLimit("You've hit your usage limit · resets 3am (Africa/Johannesburg)", NOW);
  assert.deepEqual(result, { resetAt: new Date(Date.parse('2026-12-14T01:00:00Z') + RESET_SLACK_MS).toISOString(), stated: '3am (Africa/Johannesburg)' });
});
test('AC1: a billing message is still a billing hold', Q, () => {
  assert.deepEqual(usageLimit("You can't use your Claude subscription right now", NOW), { ...SIGN_IN_HOLD, kind: 'billing' });
});

async function setup(driver: Driver = new MockDriver(0)) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-signin-'));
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
async function close(factory: Factory) {
  factory.releaseQuotaHold();
  await factory.idle(30_000);
  factory.deps.ledger.close();
}
const lastHeld = (f: Factory) => f.deps.ledger.stream('factory').filter((e) => e.type === 'factory.quota.held').at(-1);

test('AC2: an expired sign-in holds the queue with kind sign-in and resumes after release', T, async () => {
  const mock = new MockDriver(0);
  let calls = 0;
  const fail = { ok: false, rawText: '', error: SIGN_IN, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 } };
  const { factory } = await setup({ name: 'mock', probe: () => mock.probe(), run: async (req: DriverRequest) => (req.contract.role === 'spec-writer' && calls++ === 0 ? fail : mock.run(req)) });
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  const until = Date.now() + 15_000;
  while (!factory.quotaHold && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  assert.ok(factory.quotaHold, 'the factory holds its queue');
  assert.equal(factory.projector.state.works[workId].status, 'waiting-quota');
  assert.equal(factory.quotaHoldKind, 'sign-in');
  assert.equal((lastHeld(factory)?.payload as { kind?: string }).kind, 'sign-in');
  assert.equal(factory.releaseQuotaHold(), true);
  await factory.idle(30_000);
  const w = factory.projector.state.works[workId];
  assert.equal(w.status, 'done');
  const resumed = factory.deps.ledger.stream(runStream(w.runIds[1])).find((e) => e.type === 'run.resumed');
  assert.equal((resumed?.payload as { fromRunId?: string } | undefined)?.fromRunId, w.runIds[0]);
  await close(factory);
});

test('AC3: booting during a sign-in hold restores kind sign-in, and null after release', T, async () => {
  const { factory: first, config } = await setup();
  const workId = await first.submitWork({ title: 'held', request: REQUEST, mode: 'request', grants: ['src/slugify.js'] });
  await first.idle(15_000);
  const runId = 'run_signinhold1';
  const resetAt = new Date(Date.now() + 30 * 60_000).toISOString();
  first.deps.ledger.append({ stream: `work:${workId}`, type: 'work.dispatched', actor: 'agent:supervisor', payload: { runId } });
  first.deps.ledger.append({ stream: runStream(runId), type: 'run.started', actor: 'factory', payload: { workId, title: 'interrupted', track: 'S', stages: [] } });
  first.deps.ledger.append({ stream: runStream(runId), type: 'run.failed', actor: 'factory', payload: { error: SIGN_IN, usageLimit: { resetAt, stated: null, kind: 'sign-in' } } });
  first.deps.ledger.append({ stream: runStream(runId), type: 'run.completed', actor: 'factory', payload: { status: 'failed', reason: 'stopped' } });
  first.deps.ledger.append({ stream: `work:${workId}`, type: 'work.finished', actor: 'factory', payload: { status: 'waiting-quota', runId } });
  first.deps.ledger.append({ stream: 'factory', type: 'factory.quota.held', actor: 'factory', payload: { until: resetAt, runId, workId, queued: [workId], kind: 'sign-in' } });
  first.deps.ledger.close();
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) })) as Held;
  factory.boot();
  assert.ok(factory.quotaHold);
  assert.equal(factory.quotaHoldKind, 'sign-in');
  factory.releaseQuotaHold();
  assert.deepEqual([factory.quotaHold, factory.quotaHoldKind], [null, null]);
  await close(factory);
});

test('AC4: holdBanner for sign-in tells the user to run claude auth login, with no link', Q, () => {
  const result = holdBanner('sign-in' as Parameters<typeof holdBanner>[0], '14:30');
  assert.deepEqual(result, { title: 'Paused: the Claude sign-in has expired.', text: 'Run "claude auth login" in a terminal, then resume the queue. The factory tries again at 14:30.' });
  assert.equal('link' in result, false);
});
test('AC4: holdBanner for billing and limit is unchanged', Q, () => {
  assert.equal(holdBanner('billing', '14:30').link?.href, 'https://claude.ai/settings/billing');
  assert.deepEqual(holdBanner('limit', '14:30'), { title: 'Paused: driver usage limit.', text: 'Queued work starts again at 14:30.' });
  assert.deepEqual(holdBanner(null, '14:30'), holdBanner('limit', '14:30'));
});
