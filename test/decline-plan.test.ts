import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import * as supervisor from '../src/agents/supervisor.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

const ROOT = join(import.meta.dirname, '..');
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.';
const NEEDS_APPROVAL = 'Also change the login and its session tokens, encrypt them, and migrate the database schema.';
const DECLINED = 'Plan declined: nothing was started. Reply here to change the request and get a new plan.';
const T = { timeout: 30_000 };
type Status = { status?: number; message: string };

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => { open = r; });
  return { promise, open, entered: false };
}

/** Mock driver that holds supervisor calls on queued gates. */
class HeldDriver extends MockDriver {
  readonly gates: ReturnType<typeof gate>[] = [];
  constructor() { super(0); }
  override async run(req: DriverRequest): Promise<DriverResult> {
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
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-declineplan-'));
  const repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const driver = new HeldDriver();
  const factory = new Factory(createDeps(config, { mock: driver }), { maxParallelRuns: 1 });
  factory.boot();
  factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  return { factory, driver };
}

async function awaitingApproval() {
  const ctx = await setup();
  const id = await ctx.factory.submitWork({ title: 'plan', request: REQUEST, mode: 'request', grants: ['src/slugify.js'] });
  await ctx.factory.idle(15_000);
  await ctx.factory.reply(id, NEEDS_APPROVAL);
  await ctx.factory.idle(15_000);
  assert.equal(supervisor.loadWork(ctx.factory.deps, id)?.status, 'awaiting-approval');
  return { ...ctx, id };
}

const events = (f: Factory, id: string, type: string) => f.deps.ledger.stream(supervisor.workStream(id)).filter((e) => e.type === type);

test('AC1: declining a plan awaiting approval returns ok and marks the work rejected without runs', T, async () => {
  const { factory, id } = await awaitingApproval();
  assert.deepEqual(factory.declinePlan(id), { ok: true });
  const w = supervisor.loadWork(factory.deps, id)!;
  assert.equal(w.status, 'rejected');
  assert.equal(w.runIds.length, 0);
  await factory.idle(15_000);
});

test('AC1: declining a plan appends work.rejected by the user with reason "plan declined" and posts the decline message', T, async () => {
  const { factory, id } = await awaitingApproval();
  factory.declinePlan(id);
  const rejected = events(factory, id, 'work.rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].actor, 'user');
  assert.deepEqual(rejected[0].payload, { reason: 'plan declined' });
  assert.ok(events(factory, id, 'work.message').some((e) => e.payload.text === DECLINED));
  await factory.idle(15_000);
});

test('AC1: approving a declined plan is refused with 409 and appends nothing', T, async () => {
  const { factory, id } = await awaitingApproval();
  factory.declinePlan(id);
  const before = factory.deps.ledger.all().length;
  assert.throws(() => factory.approvePlan(id), (e: Status) => e.status === 409 && e.message === `work ${id} was rejected; reply to it for a new plan`);
  assert.equal(factory.deps.ledger.all().length, before);
  await factory.idle(15_000);
});

test('AC1: declining a plan twice is refused with 409 naming the rejected status', T, async () => {
  const { factory, id } = await awaitingApproval();
  factory.declinePlan(id);
  assert.throws(() => factory.declinePlan(id), (e: Status) => e.status === 409 && e.message === `work ${id} has no plan awaiting approval (status: rejected)`);
  await factory.idle(15_000);
});

test('AC2: a reply to declined work yields a new plan that can be approved and run', T, async () => {
  const { factory, id } = await awaitingApproval();
  factory.declinePlan(id);
  await factory.reply(id, NEEDS_APPROVAL);
  await factory.idle(15_000);
  assert.equal(supervisor.loadWork(factory.deps, id)?.status, 'awaiting-approval');
  factory.approvePlan(id);
  await waitFor(() => (supervisor.loadWork(factory.deps, id)?.runIds.length ?? 0) >= 1, 'the work to run');
  await factory.idle(15_000);
});

test('AC3: declining while the plan is being assessed again is refused with 409 and appends nothing', T, async () => {
  const { factory, driver, id } = await awaitingApproval();
  const g = gate();
  driver.gates.push(g);
  const pending = factory.reply(id, NEEDS_APPROVAL);
  await waitFor(() => g.entered, 'the assessment to block');
  const before = factory.deps.ledger.all().length;
  try {
    assert.throws(() => factory.declinePlan(id), (e: Status) => e.status === 409 && e.message === `work ${id} is being assessed; decline its plan once the assessment has ended` && /being assessed/.test(e.message));
    assert.equal(factory.deps.ledger.all().length, before);
  } finally {
    g.open();
    await pending;
    await factory.idle(15_000);
  }
});

test('AC4: declining unknown work is refused with 404', T, async () => {
  const { factory } = await setup();
  assert.throws(() => factory.declinePlan('w_missing'), (e: Status) => e.status === 404 && e.message === 'unknown work w_missing');
  await factory.idle(15_000);
});

test('AC5: the decline route and the Decline plan button are present', T, () => {
  const main = readFileSync(join(ROOT, 'src/server/main.ts'), 'utf8');
  const view = readFileSync(join(ROOT, 'web/src/views/Work.tsx'), 'utf8');
  assert.ok(main.includes("'/api/work/:id/decline'"), 'main.ts has the /api/work/:id/decline route');
  assert.ok(main.includes('factory.declinePlan(p.id)'), 'the route returns factory.declinePlan(p.id)');
  assert.ok(view.includes('Decline plan'), 'Work.tsx has a Decline plan button');
  assert.ok(view.includes('/api/work/${w.id}/decline'));
});
