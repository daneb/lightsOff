import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { REVIEW_GOALS_TASK, runStream } from '../src/agents/pipeline.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

const ROOT = join(import.meta.dirname, '..');
const REQUEST = `Add a slugify(text) function so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"

Non-goals: transliteration. Constraint: no new dependencies.`;
const FEEDBACK = '# Review feedback to address';
const TEST = 'test/slugify.test.js';
const CONCERNS = ['CONCERN-1: AC3 says "a-b" but the test expects "a--b"', 'CONCERN-2: the error type contradicts AC4'];
const NOTES = ['ANSWER: both tests contradicted the criteria; corrected their expected values'];
const OBJECTION = [
  'The developer of slice S1 could not make every test pass and reported the concerns in the review feedback. They are claims, not facts, and some may not be about the tests. Check each one against the acceptance criteria and the code.',
  'Change a test only if it is wrong: it contradicts the criteria or itself, expects a wrong value, can\'t work as written, or needs a change to a file outside src/**, which is all the developer may change. A criterion can be wrong too, such as a sum that doesn\'t add up.',
  'Correct such a test; remove a check only if nothing the developer may change can satisfy it. If the code is what is wrong, change nothing: a test is not wrong because it is hard to pass. Leave all other tests as they are.',
  'Answer each concern in `notes`, and say which checks you changed or removed and why.',
].join('\n');
const REVIEW_TASK = `Review the diff for slice S1 against its acceptance criteria and the design. ${REVIEW_GOALS_TASK}`;
const REVIEWER_TEXT = 'After the developer reported a problem with the tests, the test engineer changed them: see `testCorrection` in the slice. Judge that change yourself. If it drops or weakens a check that was right, that is a blocker in the test file. If it was right because a criterion has a mistake in it, or needs a change to a file outside src/** that the developer may not make, report that criterion as a minor finding, not as a blocker.';
const KEPT = 'slice S1: developer stage failed (tests failing (exit 1); the test engineer checked the developer\'s concerns and kept the tests)';
const TODAY = 'slice S1: developer stage failed (tests failing (exit 1))';
type Finding = { severity: string; file: string; line: number; message: string };
const reject = (f: Finding) => ({ verdict: 'request-changes', summary: 'changes needed', findings: [f] });
const approve = () => ({ verdict: 'approve', summary: 'fine', findings: [] });
const SRC_MAJOR: Finding = { severity: 'major', file: 'src/slugify.js', line: 1, message: 'SRCMAJOR: rename variable' };
type Opts = { wrong?: boolean; concerns?: string[]; fix?: 'fix' | 'keep' | 'delete' | 'partial' | 'limit'; implement?: boolean; big?: boolean; reviews?: unknown[] };
const isWrong = (cwd: string) => existsSync(join(cwd, TEST)) && /a--b|RangeError/.test(readFileSync(join(cwd, TEST), 'utf8'));
const edit = (file: string, from: string, to: string) => writeFileSync(file, readFileSync(file, 'utf8').replace(from, to));
const done = (output: unknown): DriverResult => ({ ok: true, output, rawText: JSON.stringify(output), usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } });

/** When `wrong`, the first tests contradict AC3 and AC4; the developer objects; the test engineer reacts as `fix` says. */
class ObjectionDriver extends MockDriver {
  calls: { role: string; prompt: string; implPresent: boolean }[] = [];
  readonly o: Opts;
  constructor(o: Opts) { super(0); this.o = o; }
  override async run(req: DriverRequest): Promise<DriverResult> {
    const role = req.contract.role, file = join(req.cwd, TEST);
    const devRuns = this.calls.filter((c) => c.role === 'developer').length;
    this.calls.push({ role, prompt: req.prompt, implPresent: existsSync(join(req.cwd, 'src/slugify.js')) });
    if (role === 'reviewer' && this.o.reviews) return done(this.o.reviews.length > 1 ? this.o.reviews.shift() : this.o.reviews[0]);
    if (role === 'test-engineer' && req.prompt.includes(FEEDBACK)) {
      const fix = this.o.fix ?? 'fix';
      if (fix === 'limit') return { ...done(undefined), ok: false, error: "You've hit your usage limit · resets 3am" };
      if (fix === 'delete') rmSync(file);
      if (fix === 'partial' || fix === 'fix') edit(file, "'a--b'", "'a-b'");
      if (fix === 'fix') { edit(file, 'RangeError', 'TypeError'); appendFileSync(file, '// corrected\n'); }
      return done({ testsAdded: [{ file: TEST, name: 'collapses and trims separators', coversAc: 'AC3' }], expectedFailureReason: 'none', notes: NOTES });
    }
    if (role === 'developer' && devRuns === 0 && this.o.implement === false) return done({ summary: 'nothing', filesChanged: [], concerns: CONCERNS, followUps: [] });
    const out = await super.run(req);
    if (role === 'test-engineer' && this.o.wrong) { edit(file, "'a-b'", "'a--b'"); edit(file, 'TypeError', 'RangeError'); }
    if (role !== 'developer') return out;
    if (this.o.big) writeFileSync(join(req.cwd, 'src/big.js'), '// filler\n'.repeat(900));
    return done({ ...(out.output as object), concerns: isWrong(req.cwd) ? (this.o.concerns ?? CONCERNS) : [] });
  }
}

async function runWith(driver: ObjectionDriver) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-objection-'));
  const repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot();
  factory.startSetup();
  for (const a of ['mock', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  // Held work never becomes idle, so that case waits for the hold itself.
  if (driver.o.fix === 'limit') while (factory.projector.state.works[workId].status !== 'waiting-quota') await new Promise((r) => setTimeout(r, 50));
  else await factory.idle();
  const state = factory.projector.state;
  const run = state.runs[state.works[workId].runIds[0]];
  const events = factory.deps.ledger.stream(runStream(run.id));
  const roles = events.filter((e) => e.type === 'stage.started' && (e.payload as { sliceId: string | null }).sliceId === 'S1').map((e) => (e.payload as { role: string }).role);
  const payloads = (type: string) => events.filter((e) => e.type === type).map((e) => e.payload);
  return { run, roles, status: state.works[workId].status, objection: payloads('slice.test-objection'), revision: payloads('slice.test-revision') };
}

const taskOf = (prompt: string) => prompt.split('\n\n# ')[0].replace(/^# Task\n/, '');
const section = (prompt: string, title: string) => JSON.parse(prompt.split('\n\n# ').find((x) => x.startsWith(`${title}\n`))!.slice(title.length + 1).replace(/^```json\n/, '').replace(/\n```$/, ''));
const opts = { timeout: 120_000 };
let cached: Promise<{ driver: ObjectionDriver; result: Awaited<ReturnType<typeof runWith>> }> | undefined;
const corrected = () => (cached ??= (async () => { const driver = new ObjectionDriver({ wrong: true }); return { driver, result: await runWith(driver) }; })());

test('a developer that fails only tests-green with concerns is followed by a test-engineer objection stage on the committed work', opts, async () => {
  const { driver } = await corrected();
  const te = driver.calls.filter((c) => c.role === 'test-engineer')[1];
  assert.ok(te, 'a second test-engineer stage runs');
  assert.ok(te.implPresent, 'the developer\'s work is committed before the objection stage');
  assert.ok(taskOf(te.prompt).startsWith(OBJECTION), taskOf(te.prompt));
  assert.ok(!taskOf(te.prompt).startsWith('The review of slice'));
  const feedback = (section(te.prompt, 'Review feedback to address') as Finding[]).map(({ severity, file, message }) => ({ severity, file, message }));
  assert.deepEqual(feedback, CONCERNS.map((message) => ({ severity: 'major', file: TEST, message })));
});
test('corrected tests that pass go straight to the reviewer with no further developer stage', opts, async () => {
  const { result } = await corrected();
  assert.equal(result.run.status, 'completed', result.run.haltReason);
  assert.deepEqual(result.roles.slice(0, 5), ['test-engineer', 'developer', 'test-engineer', 'reviewer', 'security']);
});
test('corrected tests that still fail send the developer again, without using up a review loop', opts, async () => {
  const loops = DEFAULT_CONFIG.pipeline.maxReviewLoops;
  const reviews = [...Array.from({ length: loops }, () => reject(SRC_MAJOR)), approve()];
  const { run, roles } = await runWith(new ObjectionDriver({ wrong: true, implement: false, reviews }));
  assert.equal(run.status, 'completed', run.haltReason);
  assert.deepEqual(roles.slice(0, 5), ['test-engineer', 'developer', 'test-engineer', 'developer', 'reviewer']);
  assert.equal(roles.filter((r) => r === 'reviewer').length, loops + 1);
});
test('a test engineer that keeps the tests fails the run with the kept-the-tests message and no review', opts, async () => {
  const { run, roles, objection } = await runWith(new ObjectionDriver({ wrong: true, fix: 'keep' }));
  assert.equal(run.haltReason, KEPT);
  assert.ok(!roles.includes('reviewer'));
  assert.deepEqual(objection, [{ sliceId: 'S1', concerns: 2, changed: false, answer: NOTES }]);
});
test('a test engineer that leaves the slice without test files fails the run with the kept-the-tests message', opts, async () => {
  const { run, roles } = await runWith(new ObjectionDriver({ wrong: true, fix: 'delete' }));
  assert.equal(run.haltReason, KEPT);
  assert.ok(!roles.includes('reviewer'));
});
test('the objection check runs once per slice: a second failing developer with concerns fails as today', opts, async () => {
  const { run, roles, objection } = await runWith(new ObjectionDriver({ wrong: true, fix: 'partial' }));
  assert.equal(run.haltReason, TODAY);
  assert.deepEqual(roles, ['test-engineer', 'developer', 'test-engineer', 'developer']);
  assert.equal(objection.length, 1);
});
test('no objection check without concerns: the developer stage fails as today', opts, async () => {
  const { run, roles, objection } = await runWith(new ObjectionDriver({ wrong: true, concerns: [] }));
  assert.deepEqual([run.haltReason, roles, objection], [TODAY, ['test-engineer', 'developer'], []]);
});
test('no objection check when a 900-line source file also breaks the line budget: the developer stage fails as today', opts, async () => {
  const { run, roles, objection } = await runWith(new ObjectionDriver({ wrong: true, big: true }));
  assert.deepEqual([run.haltReason, roles, objection], [TODAY, ['test-engineer', 'developer'], []]);
});
test('the objection stage records slice.test-objection and no slice.test-revision', opts, async () => {
  const { result } = await corrected();
  assert.deepEqual(result.objection, [{ sliceId: 'S1', concerns: 2, changed: true, answer: NOTES }]);
  assert.deepEqual(result.revision, []);
});
test('a later reviewer sees testCorrection with the correction patch alone and the reviewer text in its task', opts, async () => {
  const { driver } = await corrected();
  const rev = driver.calls.find((c) => c.role === 'reviewer'); assert.ok(rev, 'a reviewer runs after the correction');
  assert.equal(taskOf(rev.prompt), `${REVIEW_TASK} ${REVIEWER_TEXT}`);
  const { reported, answer, patch } = section(rev.prompt, 'Your slice').testCorrection;
  assert.deepEqual(section(rev.prompt, 'Your slice').developerConcerns, [], 'answered concerns are only in testCorrection');
  assert.deepEqual([reported, answer], [CONCERNS, NOTES]);
  assert.ok(patch.includes("+  assert.equal(slugify('  a -- b  '), 'a-b');"), patch);
  assert.ok(patch.includes('+// corrected') && !patch.includes('src/slugify.js'), patch);
});
test('a slice without a test correction gives the reviewer no testCorrection and today\'s task', opts, async () => {
  const driver = new ObjectionDriver({});
  await runWith(driver);
  const rev = driver.calls.find((c) => c.role === 'reviewer')!;
  assert.equal(taskOf(rev.prompt), REVIEW_TASK);
  assert.equal(section(rev.prompt, 'Your slice').testCorrection, undefined);
});
test('a post-review test revision keeps today\'s task and slice.test-revision event', opts, async () => {
  const driver = new ObjectionDriver({ reviews: [reject({ ...SRC_MAJOR, file: TEST, message: 'TESTMAJOR' }), approve()] });
  const { run, objection, revision } = await runWith(driver);
  assert.equal(run.status, 'completed', run.haltReason);
  assert.ok(taskOf(driver.calls.filter((c) => c.role === 'test-engineer')[1].prompt).startsWith('The review of slice S1 found problems in its tests.'));
  assert.deepEqual([objection, revision], [[], [{ sliceId: 'S1', loop: 1, findings: 1 }]]);
});
test('every later reviewer sees the correction, also after another review loop', opts, async () => {
  const driver = new ObjectionDriver({ wrong: true, reviews: [reject(SRC_MAJOR), approve()] });
  await runWith(driver);
  const reviews = driver.calls.filter((c) => c.role === 'reviewer');
  assert.equal(reviews.length, 2);
  for (const r of reviews) {
    assert.deepEqual(section(r.prompt, 'Your slice').testCorrection?.reported, CONCERNS);
    assert.equal(taskOf(r.prompt), `${REVIEW_TASK} ${REVIEWER_TEXT}`);
  }
});
test('a usage limit during the check holds the work instead of failing it', opts, async () => {
  const { status, objection } = await runWith(new ObjectionDriver({ wrong: true, fix: 'limit' }));
  assert.deepEqual([status, objection], ['waiting-quota', []]);
});
