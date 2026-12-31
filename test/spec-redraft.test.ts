import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import * as pipeline from '../src/agents/pipeline.ts';
import { loadWork, specToMarkdown, workStream } from '../src/agents/supervisor.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

const ROOT = join(import.meta.dirname, '..');
const T = { timeout: 90_000 };
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.';
const REPLY = 'Also trim the text.';
const TESTS_ONLY = ' This work only adds tests for code that already works: only test files may change. Write each criterion for behaviour the code has today, and never allow or suggest a change to a source file, not even a small one to make testing easier.';
const LAST_DRAFT = 'The last draft of the specification. Keep what the request above doesn\'t ask to change:';
type Status = { status?: number };

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => { open = r; });
  return { promise, open, entered: false };
}

/** Records the spec writer's prompts and can hold back its next answer. */
class SpecSpy extends MockDriver {
  prompts: string[] = [];
  hold: ReturnType<typeof gate> | undefined;
  constructor() { super(0); }
  override async run(req: DriverRequest): Promise<DriverResult> {
    if (req.contract.role === 'spec-writer') {
      this.prompts.push(req.prompt);
      const g = this.hold;
      this.hold = undefined;
      if (g) { g.entered = true; await g.promise; }
    }
    return super.run(req);
  }
}

async function waitFor(cond: () => boolean, what: string, ms = 30_000) {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const between = (s: string, from: string, to: string) => { const i = s.indexOf(from) + from.length; return s.slice(i, s.indexOf(to, i)); };
const taskOf = (prompt: string) => between(prompt, '# Task\n', '\n\n# Work request\n');
const requestOf = (prompt: string) => between(prompt, '# Work request\n', '\n\n# Repository file map\n');

async function setup() {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-redraft-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const driver = new SpecSpy();
  const factory = new Factory(createDeps(config, { mock: driver }), { maxParallelRuns: 1 });
  factory.boot(); factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const work = (id: string) => factory.projector.state.works[id];
  const events = (id: string, type: string) => factory.deps.ledger.stream(workStream(id)).filter((e) => e.type === type);
  return { factory, driver, work, events };
}

async function drafted(kind?: 'tests-only') {
  const ctx = await setup();
  const id = await ctx.factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'spec', ...(kind ? { kind } : {}) });
  await waitFor(() => ctx.events(id, 'work.spec.drafted').length === 1 && ctx.work(id)?.status === 'spec-review', 'the first draft');
  await ctx.factory.idle(30_000);
  return { ...ctx, id };
}

async function runSpecTask(kind?: 'tests-only') {
  const { factory, driver, work } = await setup();
  const id = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request', ...(kind ? { kind } : {}) });
  await waitFor(() => work(id)?.status === 'awaiting-approval' || work(id)?.runIds.length > 0, 'a plan or a run');
  if (work(id).status === 'awaiting-approval') factory.approvePlan(id);
  await waitFor(() => driver.prompts.length > 0, 'the spec stage of the run');
  await factory.idle(60_000).catch(() => {});
  return taskOf(driver.prompts[0]);
}

test('AC1: TESTS_ONLY_SPEC_TASK is exported with the exact text, leading space included', T, () => {
  assert.equal(pipeline.TESTS_ONLY_SPEC_TASK, TESTS_ONLY);
});

test('AC1: draftSpec gives tests-only work SPEC_WRITER_TASK + TESTS_ONLY_SPEC_TASK and ordinary work SPEC_WRITER_TASK alone', T, async () => {
  const testsOnly = await drafted('tests-only');
  const ordinary = await drafted();
  assert.equal(taskOf(testsOnly.driver.prompts[0]), pipeline.SPEC_WRITER_TASK + TESTS_ONLY);
  assert.equal(taskOf(ordinary.driver.prompts[0]), pipeline.SPEC_WRITER_TASK);
});

test('AC1: the spec stage of a run gives tests-only work SPEC_WRITER_TASK + TESTS_ONLY_SPEC_TASK and ordinary work SPEC_WRITER_TASK alone', { timeout: 180_000 }, async () => {
  assert.equal(await runSpecTask('tests-only'), pipeline.SPEC_WRITER_TASK + TESTS_ONLY);
  assert.equal(await runSpecTask(), pipeline.SPEC_WRITER_TASK);
});

test('AC2/AC3: a reply during spec-review amends the request and redrafts with the last draft, without a scope assessment', T, async () => {
  const { factory, driver, work, events, id } = await drafted();
  const first = loadWork(factory.deps, id)!.spec!;
  await factory.reply(id, REPLY);
  await factory.idle(30_000);
  assert.equal(work(id).status, 'spec-review');
  assert.equal(events(id, 'work.spec.drafted').length, 2);
  assert.deepEqual(work(id).spec, events(id, 'work.spec.drafted')[1].payload.spec);
  assert.equal(loadWork(factory.deps, id)!.request, `${REQUEST}\n\n${REPLY}`);
  assert.equal(events(id, 'work.scope.assessed').length, 0);
  assert.equal(driver.prompts.length, 2);
  assert.equal(requestOf(driver.prompts[0]), REQUEST);
  assert.equal(requestOf(driver.prompts[1]), `${REQUEST}\n\n${REPLY}\n\n---\n${LAST_DRAFT}\n\n${specToMarkdown(first)}`);
});

test('AC4: accepting or replying while a draft is held back is refused with 409 and records nothing', T, async () => {
  const { factory, driver, work, id } = await drafted();
  const g = gate();
  driver.hold = g;
  const pending = factory.reply(id, REPLY);
  await waitFor(() => g.entered, 'the second draft to be held back');
  assert.equal(work(id).status, 'spec-review');
  const before = factory.deps.ledger.all().length;
  await assert.rejects(factory.acceptSpec(id), (e: Status) => e.status === 409);
  await assert.rejects(factory.reply(id, 'Also lowercase it.'), (e: Status) => e.status === 409);
  assert.equal(factory.deps.ledger.all().length, before);
  g.open();
  await pending;
  await factory.idle(30_000);
});

test('AC5: replying and accepting as soon as a new draft shows are not refused', T, async () => {
  const { factory, driver, work, events, id } = await drafted();
  const first = factory.reply(id, REPLY);
  await waitFor(() => events(id, 'work.spec.drafted').length === 2 && work(id).status === 'spec-review', 'the second draft');
  await factory.reply(id, 'Also lowercase it.');
  assert.equal(events(id, 'work.spec.drafted').length, 3);
  assert.equal(driver.prompts.length, 3);
  await first;
  await factory.acceptSpec(id);
  assert.notEqual(work(id).status, 'spec-review');
  await factory.idle(60_000).catch(() => {});
});
