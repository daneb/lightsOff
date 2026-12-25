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
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

const ROOT = join(import.meta.dirname, '..');
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.';
const SIMPLE = 'Also trim the text.';
const NEEDS_APPROVAL = 'Also change the login and its session tokens, encrypt them, and migrate the database schema.';
const LIMIT = "You've hit your 5-hour limit · resets 3am (Africa/Johannesburg)";
const T = { timeout: 60_000 };
type Status = { status?: number; message: string };

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => { open = r; });
  return { promise, open, entered: false };
}

/** Mock driver that can fail its first test-engineer call with a usage limit, and holds supervisor calls on queued gates. */
class HeldDriver extends MockDriver {
  limitOnce = false;
  readonly gates: ReturnType<typeof gate>[] = [];
  constructor() { super(0); }
  override async run(req: DriverRequest): Promise<DriverResult> {
    if (req.contract.role === 'test-engineer' && this.limitOnce) { this.limitOnce = false; return { ok: false, rawText: '', error: LIMIT, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 } }; }
    const g = req.contract.role === 'supervisor' ? this.gates.shift() : undefined;
    if (g) { g.entered = true; await g.promise; }
    return super.run(req);
  }
}

async function waitFor(cond: () => boolean, what: string, ms = 15_000) {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function setup() {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-heldreply-'));
  const repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const driver = new HeldDriver();
  const factory = new Factory(createDeps(config, { mock: driver }), { maxParallelRuns: 1 });
  factory.boot();
  factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const work = (id: string) => factory.projector.state.works[id];
  return { factory, driver, work };
}

async function heldWork() {
  const ctx = await setup();
  ctx.driver.limitOnce = true;
  const id = await ctx.factory.submitWork({ title: 'held', request: REQUEST, mode: 'request' });
  await waitFor(() => !!ctx.factory.quotaHold && ctx.work(id)?.status === 'waiting-quota', 'the usage-limit hold');
  return { ...ctx, id };
}

const roles = (f: Factory, runId: string) => f.deps.ledger.stream(runStream(runId)).filter((e) => e.type === 'stage.started').map((e) => String(e.payload.role));
const superseded = (f: Factory, runId: string) => f.deps.ledger.stream(runStream(runId)).filter((e) => e.type === 'run.superseded').length;

async function awaitingApproval() {
  const ctx = await setup();
  const id = await ctx.factory.submitWork({ title: 'plan', request: REQUEST, mode: 'request', grants: ['src/slugify.js'] });
  await ctx.factory.idle(15_000);
  await ctx.factory.reply(id, NEEDS_APPROVAL);
  await ctx.factory.idle(15_000);
  assert.equal(ctx.work(id).status, 'awaiting-approval');
  return { ...ctx, id };
}

test('AC1: a reply to held work makes its next run start afresh with spec-writer, without superseding the interrupted run', T, async () => {
  const { factory, work, id } = await heldWork();
  await factory.reply(id, SIMPLE);
  factory.releaseQuotaHold();
  await waitFor(() => work(id).runIds.length >= 2, 'the second run');
  await factory.idle(15_000);
  const [first, second] = work(id).runIds;
  assert.equal(roles(factory, second)[0], 'spec-writer');
  assert.equal(superseded(factory, first), 0);
});

test('AC2: held work without a reply still resumes from the interrupted run', T, async () => {
  const { factory, work, id } = await heldWork();
  factory.releaseQuotaHold();
  await waitFor(() => work(id).runIds.length >= 2, 'the second run');
  await factory.idle(15_000);
  assert.equal(roles(factory, work(id).runIds[1]).includes('spec-writer'), false);
});

test('AC3/AC4: plan approval is refused with 409 while an assessment is under way, and succeeds once it ends', T, async () => {
  const { factory, driver, id } = await awaitingApproval();
  const g = gate();
  driver.gates.push(g);
  const pending = factory.reply(id, NEEDS_APPROVAL);
  await waitFor(() => g.entered, 'the assessment to block');
  const before = factory.deps.ledger.all().length;
  assert.throws(() => factory.approvePlan(id), (e: Status) => e.status === 409 && /being assessed/.test(e.message));
  assert.equal(factory.deps.ledger.all().length, before);
  g.open();
  await pending;
  assert.doesNotThrow(() => factory.approvePlan(id));
  await factory.idle(15_000);
});

test('AC5: an assessment that throws does not block plan approval', T, async () => {
  const { factory, id } = await awaitingApproval();
  const original = factory.manifest;
  factory.manifest = () => { throw new Error('manifest unavailable'); };
  await assert.rejects(factory.reply(id, NEEDS_APPROVAL), /manifest unavailable/);
  factory.manifest = original;
  assert.doesNotThrow(() => factory.approvePlan(id));
  await factory.idle(15_000);
});

test('AC6: an older assessment that ends after a removed and a newer one began does not start the work', T, async () => {
  const { factory, driver, work, id } = await awaitingApproval();
  const runs = work(id).runIds.length;
  const older = gate(), newest = gate();
  driver.gates.push(older);
  const olderReply = factory.reply(id, SIMPLE);
  await waitFor(() => older.entered, 'the older assessment to block');
  await factory.reply(id, NEEDS_APPROVAL);
  driver.gates.push(newest);
  const newestReply = factory.reply(id, NEEDS_APPROVAL);
  await waitFor(() => newest.entered, 'the newest assessment to block');
  older.open();
  await olderReply;
  newest.open();
  await newestReply;
  await factory.idle(15_000);
  assert.equal(work(id).runIds.length, runs);
});

test('an older assessment that ends first leaves approval refused while the newest is under way', T, async () => {
  const { factory, driver, id } = await awaitingApproval();
  const older = gate(), newest = gate();
  driver.gates.push(older, newest);
  const olderReply = factory.reply(id, NEEDS_APPROVAL);
  await waitFor(() => older.entered, 'the older assessment to block');
  const newestReply = factory.reply(id, NEEDS_APPROVAL);
  await waitFor(() => newest.entered, 'the newest assessment to block');
  older.open();
  await olderReply;
  assert.throws(() => factory.approvePlan(id), (e: Status) => e.status === 409);
  newest.open();
  await newestReply;
  assert.doesNotThrow(() => factory.approvePlan(id));
  await factory.idle(15_000);
});
