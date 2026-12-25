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
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

const ROOT = join(import.meta.dirname, '..');
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.';
const SIMPLE = 'Also trim the text.';
const NEEDS_APPROVAL = 'Also change the login and its session tokens, encrypt them, and migrate the database schema.';
const T = { timeout: 60_000 };
type Status = { status?: number; message: string };

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => { open = r; });
  return { promise, open, entered: false };
}

/** Mock driver whose first spec-writer call, and optionally the next supervisor call, wait for a test-controlled promise. */
class GatedDriver extends MockDriver {
  readonly specWriter = gate();
  supervisor: ReturnType<typeof gate> | null = null;
  #specCalls = 0;
  constructor() { super(0); }
  override async run(req: DriverRequest): Promise<DriverResult> {
    if (req.contract.role === 'spec-writer' && this.#specCalls++ === 0) { this.specWriter.entered = true; await this.specWriter.promise; }
    if (req.contract.role === 'supervisor' && this.supervisor && !this.supervisor.entered) { this.supervisor.entered = true; await this.supervisor.promise; }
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
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-requeue-'));
  const repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const driver = new GatedDriver();
  const factory = new Factory(createDeps(config, { mock: driver }), { maxParallelRuns: 1 });
  factory.boot();
  factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const work = (id: string) => factory.projector.state.works[id];
  const first = await factory.submitWork({ title: 'first', request: REQUEST, mode: 'request' });
  await waitFor(() => driver.specWriter.entered, 'the first run to block in spec-writer');
  const second = await factory.submitWork({ title: 'second', request: REQUEST, mode: 'request' });
  await waitFor(() => work(second)?.status === 'queued', 'the second work to be queued');
  return { factory, driver, first, second, work };
}

test('reply to queued work whose new plan needs no approval starts it exactly once', T, async () => {
  const { factory, driver, second, work } = await setup();
  await factory.reply(second, SIMPLE);
  driver.specWriter.open();
  await factory.idle();
  assert.equal(work(second).runIds.length, 1);
});

test('reply to queued work whose new plan needs approval holds it until approved, then double approval starts it once', T, async () => {
  const { factory, driver, second, work } = await setup();
  await factory.reply(second, NEEDS_APPROVAL);
  driver.specWriter.open();
  await factory.idle();
  assert.equal(work(second).runIds.length, 0, 'not started while awaiting approval, though the slot is free');
  assert.equal(work(second).status, 'awaiting-approval');
  factory.approvePlan(second);
  factory.approvePlan(second);
  await factory.idle();
  assert.equal(work(second).runIds.length, 1);
});

test('reply to work with an active run is refused with 409 and records nothing', T, async () => {
  const { factory, driver, first, work } = await setup();
  const before = factory.deps.ledger.all().length;
  await assert.rejects(factory.reply(first, SIMPLE), (e: Status) => e.status === 409 && /active run/i.test(e.message));
  assert.equal(factory.deps.ledger.all().length, before);
  driver.specWriter.open();
  await factory.idle();
  assert.equal(work(first).runIds.length, 1);
});

test('overlapping replies where the older assessment ends last start the work exactly once', T, async () => {
  const { factory, driver, second, work } = await setup();
  const older = gate();
  driver.supervisor = older;
  const firstReply = factory.reply(second, SIMPLE);
  await waitFor(() => older.entered, 'the first reply assessment to block');
  await factory.reply(second, SIMPLE);
  older.open();
  await firstReply;
  driver.specWriter.open();
  await factory.idle();
  assert.equal(work(second).runIds.length, 1);
});

test('approving a plan of work that is already queued does not queue it twice', T, async () => {
  const { factory, driver, second, work } = await setup();
  factory.approvePlan(second);
  driver.specWriter.open();
  await factory.idle();
  assert.equal(work(second).runIds.length, 1);
});

test('an older assessment that ends last does not start work whose newer plan needs approval', T, async () => {
  const { factory, driver, second, work } = await setup();
  const older = gate();
  driver.supervisor = older;
  const firstReply = factory.reply(second, SIMPLE);
  await waitFor(() => older.entered, 'the first reply assessment to block');
  await factory.reply(second, NEEDS_APPROVAL);
  older.open();
  await firstReply;
  driver.specWriter.open();
  await factory.idle();
  assert.equal(work(second).runIds.length, 0);
});
