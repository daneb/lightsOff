import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { REVIEW_GOALS_TASK, SPEC_WRITER_TASK } from '../src/agents/pipeline.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

const REQUEST = 'Add a slugify(text) function so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nNon-goals: transliteration. Constraint: no new dependencies.';
const GOAL = 'GOAL-1: accented letters become plain ones';
const DOUBTS = [['DOUBT-1: accented letters are dropped'], ['DOUBT-2: tabs count as spaces']];
const BIGGER = '\n\nIt must handle the public API, the database schema and permission checks.';
type Json = Record<string, any>;

/** Adds a goal that no criterion covers, a doubt to each developer report, and with `split` a second slice. */
class Recorder extends MockDriver {
  reviews: string[] = [];
  doubts = structuredClone(DOUBTS);
  readonly o: { split?: boolean; rejectFirst?: boolean };
  constructor(o: Recorder['o']) { super(0); this.o = o; }
  override async run(req: DriverRequest): Promise<DriverResult> {
    const role = req.contract.role;
    if (role === 'reviewer') this.reviews.push(req.prompt);
    const out = await super.run(req), o = out.output as Json;
    if (role === 'spec-writer') o.goals = [...o.goals, GOAL];
    if (role === 'developer') o.concerns = this.doubts.shift() ?? [];
    if (role === 'architect' && this.o.split) {
      const [first] = o.slices;
      o.slices = [first, { ...first, id: 'S2', title: 'SECOND', acceptanceCriteria: first.acceptanceCriteria.slice(0, 1), dependsOn: ['S1'] }];
    }
    if (role === 'reviewer' && this.o.rejectFirst && this.reviews.length === 1) {
      return { ...out, output: { verdict: 'request-changes', summary: 'a goal is not met', findings: [{ severity: 'blocker', file: 'src/slugify.js', line: 1, message: 'goal not met' }] } };
    }
    return out;
  }
}

async function reviewsOf(o: Recorder['o']) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-goals-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const driver = new Recorder(o), factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot(); factory.startSetup();
  for (const a of ['mock', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST + (o.split ? BIGGER : ''), mode: 'request' });
  if (o.split) {
    while (factory.projector.state.works[workId].status !== 'awaiting-approval') await new Promise((r) => setTimeout(r, 50));
    factory.approvePlan(workId); // two slices need track M
  }
  await factory.idle();
  return driver.reviews.map((prompt) => {
    const part = (title: string): Json => JSON.parse(prompt.split('\n\n# ').find((x) => x.startsWith(`${title}\n`))!.replace(/^[^{]*/, '').replace(/[^}]*$/, ''));
    return { prompt, slice: part('Your slice'), spec: part('Specification') };
  });
}

const T = { timeout: 120_000 };
test('review goals: the reviewer gets the goals and the developer\'s concerns, and is told that an unmet goal blocks', T, async () => {
  const [review] = await reviewsOf({});
  assert.ok(review.prompt.includes(REVIEW_GOALS_TASK));
  assert.ok(review.spec.goals.includes(GOAL));
  assert.deepEqual([review.slice.developerConcerns, review.slice.otherSlices], [DOUBTS[0], []]);
});
test('review goals: after another developer stage the reviewer gets that stage\'s concerns', T, async () => {
  const reviews = await reviewsOf({ rejectFirst: true });
  assert.deepEqual(reviews.map((r) => r.slice.developerConcerns), DOUBTS);
});
test('review goals: a slice\'s reviewer is told what the other slices cover', T, async () => {
  const [review] = await reviewsOf({ split: true });
  const { otherSlices } = review.slice, first = review.slice.acceptanceCriteria[0];
  assert.deepEqual(otherSlices, [{ id: 'S2', title: 'SECOND', covers: [first.scenario] }]);
});
test('review goals: the wording', () => {
  assert.match(REVIEW_GOALS_TASK, /goal that is not met is a blocker .* even when no criterion covers it/);
  assert.match(REVIEW_GOALS_TASK, /unless it is the work of one of the `otherSlices`/);
  assert.match(REVIEW_GOALS_TASK, /`developerConcerns` .* claims, not facts/);
  assert.match(REVIEW_GOALS_TASK, /number of lines or files is never a blocker/);
  assert.match(SPEC_WRITER_TASK, /Cover every requirement in the request with a criterion/);
});
