import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { issueCommentText } from '../src/agents/issues.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { workStream } from '../src/agents/supervisor.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { PolicySet } from '../src/safety/policy/load.ts';
import { parsePolicies } from '../src/safety/policy/parse.ts';

const F = { timeout: 60_000 }, T = { timeout: 10_000 };
const REQUEST = `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"
- Given a non-string when slugify is called then it throws a TypeError

Non-goals: transliteration. Constraint: no new dependencies.`;
const FORBID = '@id("x.no") @reason("not today") forbid (principal, action == Action::"start", resource);';

async function work(swap: (p: PolicySet) => PolicySet) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-veto-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  factory.boot(); factory.startSetup();
  for (const a of ['mock', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  factory.deps.policies = swap(factory.deps.policies);
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request', grants: [] });
  await factory.idle();
  const w = factory.projector.state.works[workId];
  return { status: w.status, runIds: w.runIds, events: [...factory.deps.ledger.stream(workStream(workId))] };
}

const proposed = (events: LedgerEvent[]) => events.filter((e) => e.type === 'work.plan.proposed');
const said = (events: LedgerEvent[], text: string) =>
  events.some((e) => e.type === 'work.message' && String(e.payload.text).includes(text));

test('AC1: an extra forbid policy on start makes a small plan wait for approval', F, async () => {
  const r = await work((p) => ({ ...p, policies: [...p.policies, ...parsePolicies(FORBID, 'x.cedar')] }));
  assert.equal(r.status, 'awaiting-approval');
  assert.deepEqual(r.runIds, []);
  assert.deepEqual(proposed(r.events).map((e) => (e.payload.plan as { needsApproval: boolean }).needsApproval), [true]);
  assert.ok(said(r.events, '**Your approval is required** before I dispatch (not today).'));
});

test('AC2: policies that cannot be checked make a small plan wait for approval', F, async () => {
  const r = await work((p) => ({ ...p, policies: null as unknown as PolicySet['policies'] }));
  assert.equal(r.status, 'awaiting-approval');
  assert.deepEqual(r.runIds, []);
  assert.deepEqual(proposed(r.events).map((e) => (e.payload.plan as { needsApproval: boolean }).needsApproval), [true]);
  assert.ok(said(r.events, '**Your approval is required** before I dispatch (the policies could not be checked).'));
});

const URL = 'https://github.com/o/r/pull/7';
const REVIEW = `${URL}\n\nIt needs a human review because:\n- r1`;
const AUTO = `${URL}\n\nThe factory will merge it when CI passes.`;

test('AC3: a review comment names the policies that decided', T, () => {
  const text = issueCommentText(URL, { auto: false, reasons: ['r1'], policies: ['merge.track', 'merge.slices'] });
  assert.equal(text, `${REVIEW}\n\nDecided by: \`merge.track\`, \`merge.slices\``);
});

test('AC3: an auto-merge comment names the policy that decided', T, () => {
  const text = issueCommentText(URL, { auto: true, reasons: [], policies: ['merge.from-issue'] });
  assert.equal(text, `${AUTO}\n\nDecided by: \`merge.from-issue\``);
});

test('AC3: without policy ids the comment is as today', T, () => {
  assert.equal(issueCommentText(URL, { auto: false, reasons: ['r1'] }), REVIEW);
  assert.equal(issueCommentText(URL, { auto: false, reasons: ['r1'], policies: [] }), REVIEW);
  assert.equal(issueCommentText(URL, { auto: true, reasons: [] }), AUTO);
});

const PIPELINE = readFileSync(join(import.meta.dirname, '../src/agents/pipeline.ts'), 'utf8');

test('AC4: maybeAutoMerge decides once, through shadowMerge with mergeDecision', T, () => {
  assert.equal(PIPELINE.split('mergeDecision(').length - 1, 1);
  assert.ok(PIPELINE.includes('shadowMerge(shadowOf(ctx), prUrls[0], facts, mergeDecision(facts))'));
});

test('AC4: integration.merge-decision records the deciding policies between reasons and prUrl', T, () => {
  const emitted = /emit\(ctx, 'integration\.merge-decision', \{([^}]*)\}, 'factory:merge-policy'\)/.exec(PIPELINE);
  assert.ok(emitted);
  assert.match(emitted[1]!, /\breasons\b[^}]*\bpolicies: decision\.policies\b[^}]*\bprUrl\b/);
});
