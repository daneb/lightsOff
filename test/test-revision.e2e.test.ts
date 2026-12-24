import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

const ROOT = join(import.meta.dirname, '..');
const REQUEST = `Add a slugify(text) function so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"

Non-goals: transliteration. Constraint: no new dependencies.`;
const FEEDBACK = '# Review feedback to address';
const EXTRA = 'test/slugify-extra.test.js';
const EXTRA_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slugify } from '../src/index.js';

test('keeps digits', () => {
  assert.equal(slugify('Route 66'), 'route-66');
});
`;

type Finding = { severity: string; file: string; line: number; message: string };
const TEST_MAJOR: Finding = { severity: 'major', file: 'test/slugify.test.js', line: 1, message: 'TESTMAJOR: no test for digits' };
const SRC_MAJOR: Finding = { severity: 'major', file: 'src/slugify.js', line: 1, message: 'SRCMAJOR: rename variable' };
const SRC_MINOR: Finding = { severity: 'minor', file: 'src/slugify.js', line: 2, message: 'SRCMINOR: add a comment' };
const TEST_MINOR: Finding = { severity: 'minor', file: 'test/slugify.test.js', line: 2, message: 'TESTMINOR: name tests better' };
const reject = (...findings: Finding[]) => ({ verdict: 'request-changes', summary: 'changes needed', findings });
const approve = (...findings: Finding[]) => ({ verdict: 'approve', summary: 'fine', findings });

/** Scripted reviews; a test engineer that writes an extra test file and edits the first one once it sees review feedback. */
class ScriptedDriver extends MockDriver {
  calls: { role: string; prompt: string; extraPresent: boolean }[] = [];
  readonly reviews: unknown[];
  readonly reviseWith: string;
  /** What the developer does besides its own work, once it sees review feedback. */
  readonly alsoDevelop?: (cwd: string) => void;
  constructor(reviews: unknown[], reviseWith = EXTRA_TEST, alsoDevelop?: (cwd: string) => void) { super(0); this.reviews = reviews; this.reviseWith = reviseWith; this.alsoDevelop = alsoDevelop; }
  override async run(req: DriverRequest): Promise<DriverResult> {
    const role = req.contract.role;
    this.calls.push({ role, prompt: req.prompt, extraPresent: existsSync(join(req.cwd, EXTRA)) });
    if (role === 'reviewer') {
      const output = this.reviews.length > 1 ? this.reviews.shift() : this.reviews[0];
      return { ok: true, output, rawText: JSON.stringify(output), usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } };
    }
    if (role === 'test-engineer' && req.prompt.includes(FEEDBACK)) {
      writeFileSync(join(req.cwd, EXTRA), this.reviseWith);
      appendFileSync(join(req.cwd, 'test/slugify.test.js'), '// revised\n');
      const output = { testsAdded: [{ file: EXTRA, name: 'keeps digits', coversAc: 'AC1' }], expectedFailureReason: 'none', notes: [] };
      return { ok: true, output, rawText: JSON.stringify(output), usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } };
    }
    if (role === 'test-engineer' && req.prompt.includes('Fix only those errors')) writeFileSync(join(req.cwd, EXTRA), EXTRA_TEST);
    const out = await super.run(req);
    if (role === 'developer' && req.prompt.includes(FEEDBACK)) this.alsoDevelop?.(req.cwd);
    return out;
  }
}

async function runWith(driver: ScriptedDriver, lintCommand?: string) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-revision-'));
  const repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot();
  factory.startSetup();
  for (const a of ['mock', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  if (lintCommand) {
    const draft = structuredClone(factory.projector.state.setup.draft as { repos: { lintCommand?: string }[] });
    draft.repos[0].lintCommand = lintCommand;
    factory.editDraft(draft as never);
    assert.equal(await factory.verify(), true);
  }
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await factory.idle();
  const state = factory.projector.state;
  const run = state.runs[state.works[workId].runIds[0]];
  const events = factory.deps.ledger.stream(runStream(run.id));
  const started = events.filter((e) => e.type === 'stage.started' && (e.payload as { sliceId: string | null }).sliceId === 'S1');
  const roles = started.map((e) => (e.payload as { role: string }).role);
  const revision = events.filter((e) => e.type === 'slice.test-revision').map((e) => e.payload);
  const stageOf = (i: number) => (started[i]?.payload as { stageId: string } | undefined)?.stageId;
  const provided = (stageId?: string) => events.find((e) => e.type === 'context.provided' && (e.payload as { stageId: string }).stageId === stageId)?.payload as { provided: string[]; withheld: string[] } | undefined;
  const gates = (stageId?: string) => events.filter((e) => e.type === 'gate.evaluated' && (e.payload as { stageId: string }).stageId === stageId).map((e) => (e.payload as { gate: string }).gate);
  return { run, events, roles, revision, stageOf, provided, gates, text: JSON.stringify(events) };
}

const taskOf = (prompt: string) => prompt.split('\n\n# ')[0];
const opts = { timeout: 120_000 };

test('test-engineer contract takes review feedback as an input', () => {
  const c = contractFor('test-engineer', { config: DEFAULT_CONFIG });
  assert.deepEqual(c.inputs, ['slice', 'spec', 'repo-profile', 'review-feedback']);
});

test('a review blocked only by a test finding runs a test revision, then the reviewer, without a developer', opts, async () => {
  const driver = new ScriptedDriver([reject(TEST_MAJOR, SRC_MINOR), approve()]);
  const { run, events, roles, revision, stageOf, provided } = await runWith(driver);
  assert.equal(run.status, 'completed', run.haltReason);
  assert.deepEqual(roles.slice(0, 6), ['test-engineer', 'developer', 'reviewer', 'test-engineer', 'reviewer', 'security']);
  assert.deepEqual(revision, [{ sliceId: 'S1', loop: 1, findings: 1 }]);
  const revIdx = events.findIndex((e) => e.type === 'slice.test-revision');
  const stageIdx = events.findIndex((e) => e.type === 'stage.started' && (e.payload as { stageId: string }).stageId === stageOf(3));
  assert.ok(revIdx >= 0 && revIdx < stageIdx, 'slice.test-revision is written before the revision stage starts');
  assert.ok(provided(stageOf(3))?.provided.includes('review-feedback'));
  assert.ok(!provided(stageOf(3))?.withheld.includes('review-feedback'));
});

test('the first test stage gets no review feedback', opts, async () => {
  const driver = new ScriptedDriver([reject(TEST_MAJOR), approve()]);
  const { stageOf, provided } = await runWith(driver);
  assert.ok(!provided(stageOf(0))?.provided.includes('review-feedback'));
  assert.ok(!driver.calls.find((c) => c.role === 'test-engineer')?.prompt.includes(FEEDBACK));
});

test('the revision prompt carries all findings as feedback, and its task says fix, add, and do not weaken', opts, async () => {
  const driver = new ScriptedDriver([reject(TEST_MAJOR, SRC_MINOR), approve()]);
  await runWith(driver);
  const rev = driver.calls.find((c) => c.role === 'test-engineer' && c.prompt.includes(FEEDBACK));
  assert.ok(rev, 'a test-engineer prompt with review feedback');
  assert.ok(rev.prompt.includes('TESTMAJOR') && rev.prompt.includes('SRCMINOR'));
  assert.ok(!taskOf(rev.prompt).includes('TESTMAJOR'), 'review comments stay out of the task text');
  assert.match(taskOf(rev.prompt), /fix/i);
  assert.match(taskOf(rev.prompt), /missing/i);
  assert.match(taskOf(rev.prompt), /weaken|remove/i);
});

test('the test revision runs exactly the scope, protected-paths, tests-only, secret-scan and diff-budget gates', opts, async () => {
  const driver = new ScriptedDriver([reject(TEST_MAJOR), approve()]);
  const { stageOf, gates } = await runWith(driver);
  // `schema` is the runtime's own output check on every agent, not a stage gate.
  assert.deepEqual([...new Set(gates(stageOf(3)))].filter((g) => g !== 'schema').sort(),['diff-budget', 'protected-paths', 'scope', 'secret-scan', 'tests-only']);
});

test('a test revision over the line budget fails the slice with the test revision prefix', opts, async () => {
  const driver = new ScriptedDriver([reject(TEST_MAJOR), approve()], EXTRA_TEST + '// filler\n'.repeat(5000));
  const { run, text } = await runWith(driver);
  assert.notEqual(run.status, 'completed');
  assert.match(text, /slice S1: test revision failed/);
});

test('a failing suite after the revision does not fail the slice; the developer runs next', opts, async () => {
  const failing = EXTRA_TEST.replace("'route-66'", "'route-sixty-six'");
  const driver = new ScriptedDriver([reject(TEST_MAJOR), approve()], failing);
  const { roles, text } = await runWith(driver);
  assert.deepEqual(roles.slice(0, 5), ['test-engineer', 'developer', 'reviewer', 'test-engineer', 'developer']);
  assert.doesNotMatch(text, /test revision failed/);
});

test('other blockers remaining send the developer next, with all findings and the revised tests in place', opts, async () => {
  const driver = new ScriptedDriver([reject(TEST_MAJOR, SRC_MAJOR), approve()]);
  const { run, roles, revision } = await runWith(driver);
  assert.equal(run.status, 'completed', run.haltReason);
  assert.deepEqual(roles.slice(0, 7), ['test-engineer', 'developer', 'reviewer', 'test-engineer', 'developer', 'reviewer', 'security']);
  assert.deepEqual(revision, [{ sliceId: 'S1', loop: 1, findings: 1 }]);
  const dev = driver.calls.filter((c) => c.role === 'developer')[1];
  assert.ok(dev.prompt.includes('TESTMAJOR') && dev.prompt.includes('SRCMAJOR'));
  assert.ok(dev.extraPresent, 'the revised test file is in the developer workspace');
  assert.ok(dev.prompt.includes(EXTRA), 'the developer is told about the added test file');
});

test('skipping the developer lasts for one review: a later finding in the source still goes to the developer', opts, async () => {
  const driver = new ScriptedDriver([reject(TEST_MAJOR), reject(SRC_MAJOR), approve()]);
  const { run, roles } = await runWith(driver);
  assert.equal(run.status, 'completed', run.haltReason);
  assert.deepEqual(roles.slice(0, 8), ['test-engineer', 'developer', 'reviewer', 'test-engineer', 'reviewer', 'developer', 'reviewer', 'security']);
});

test('reviews that keep failing stop after maxReviewLoops + 1 reviews, with no revision after the last', opts, async () => {
  const driver = new ScriptedDriver([reject(TEST_MAJOR)]);
  const { roles, revision, text } = await runWith(driver);
  assert.equal(roles.filter((r) => r === 'reviewer').length, DEFAULT_CONFIG.pipeline.maxReviewLoops + 1);
  assert.equal(revision.length, DEFAULT_CONFIG.pipeline.maxReviewLoops);
  assert.equal(roles.at(-1), 'reviewer');
  assert.match(text, /slice S1: review not approved after 3 loop\(s\)/);
});

test('blockers only in source files send the developer next with no test revision', opts, async () => {
  const driver = new ScriptedDriver([reject(SRC_MAJOR, TEST_MINOR), approve()]);
  const { run, roles, revision, events } = await runWith(driver);
  assert.equal(run.status, 'completed', run.haltReason);
  assert.deepEqual(roles.slice(0, 6), ['test-engineer', 'developer', 'reviewer', 'developer', 'reviewer', 'security']);
  assert.deepEqual(revision, []);
  assert.ok(events.some((e) => e.type === 'slice.review-loop'));
});

test('an approved review with only minor test findings goes on without a test revision', opts, async () => {
  const driver = new ScriptedDriver([approve(TEST_MINOR)]);
  const { run, roles, revision } = await runWith(driver);
  assert.equal(run.status, 'completed', run.haltReason);
  assert.equal(roles.filter((r) => r === 'test-engineer').length, 1);
  assert.deepEqual(revision, []);
});

test('the revision knows the slice\'s acceptance criteria', opts, async () => {
  const driver = new ScriptedDriver([reject(TEST_MAJOR), approve()]);
  await runWith(driver);
  const [first, revised] = driver.calls.filter((c) => c.role === 'test-engineer').map((c) => /"then": .*/.exec(c.prompt)?.[0]);
  assert.ok(first);
  assert.equal(revised, first);
});

test('a developer that edits a file the revision added fails tests-unmodified', opts, async () => {
  const failing = EXTRA_TEST.replace("'route-66'", "'route-sixty-six'");
  const driver = new ScriptedDriver([reject(TEST_MAJOR), approve()], failing, (cwd) => writeFileSync(join(cwd, EXTRA), EXTRA_TEST));
  const { run, events, stageOf } = await runWith(driver);
  assert.equal(run.status, 'failed');
  const failed = events.filter((e) => e.type === 'gate.evaluated' && e.payload.stageId === stageOf(4) && e.payload.passed === false).map((e) => [e.payload.gate, e.payload.detail]);
  assert.ok(failed.some(([gate, detail]) => gate === 'tests-unmodified' && String(detail).includes(EXTRA)), JSON.stringify(failed));
});

test('the test budget counts the slice\'s earlier tests; the developer\'s own budget counts none', opts, async () => {
  const filler = (n: number) => '// filler\n'.repeat(n);
  const max = DEFAULT_CONFIG.budgets.maxChangedLines, own = EXTRA_TEST.trimEnd().split('\n').length;
  const over = await runWith(new ScriptedDriver([reject(TEST_MAJOR), approve()], EXTRA_TEST + filler(max - own - 1)));
  assert.match(over.text, /slice S1: test revision failed/); // within the budget by itself, but not with the first tests
  const develop = (cwd: string) => writeFileSync(join(cwd, 'src/more.js'), filler(max / 2));
  const driver = new ScriptedDriver([reject(TEST_MAJOR, SRC_MAJOR), approve()], EXTRA_TEST + filler(max * 0.7), develop);
  const { run, roles } = await runWith(driver);
  assert.equal(run.status, 'completed', run.haltReason);
  assert.equal(roles.filter((r) => r === 'developer').length, 2);
});

test('revised tests that fail the static check are not waved through: they are repaired before the next review', opts, async () => {
  const lint = `node -e "const f='${EXTRA}',fs=require('fs');if(fs.existsSync(f)&&fs.readFileSync(f,'utf8').includes('LINT-BAD')){console.log(f+'(9,1): error TS2783: duplicate');process.exit(2)}"`;
  const { run, roles } = await runWith(new ScriptedDriver([reject(TEST_MAJOR), approve()], EXTRA_TEST + '// LINT-BAD\n'), lint);
  assert.equal(run.status, 'completed', run.haltReason);
  assert.deepEqual(roles.slice(0, 7), ['test-engineer', 'developer', 'reviewer', 'test-engineer', 'developer', 'test-engineer', 'reviewer']);
});
