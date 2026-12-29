import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mergeDecision, type MergeFacts } from '../src/safety/merge-policy.ts';
import { decide, type PolicyDecision } from '../src/safety/policy/evaluate.ts';
import { parsePolicies, type Policy } from '../src/safety/policy/parse.ts';
import { reasonsOf } from '../src/safety/policy/reasons.ts';
import type { PolicyRequest } from '../src/safety/policy/request.ts';
import { mergeRequest, startRequest } from '../src/safety/policy/work-request.ts';

const T = { timeout: 10_000 };
const URL_ = 'https://github.com/owner/repo/pull/7';
const load = (name: string): Policy[] => parsePolicies(readFileSync(new URL(`../src/safety/policy/${name}`, import.meta.url), 'utf8'), name);
const all = (): Policy[] => [...load('merge.cedar'), ...load('start.cedar'), ...load('approve.cedar')];

const issue = { repo: 'owner/repo', number: 3, url: 'https://github.com/owner/repo/issues/3', authorAssociation: 'OWNER', injection: [] as string[] };
const base: MergeFacts = {
  issue, track: 'S', prRepo: 'owner/repo', factoryRepo: false, repoAllows: true, slices: 1, reusedSlices: 0,
  grants: [], changedFiles: ['src/a.ts'], criticalPaths: ['src/crit/**'], protectedPaths: ['src/safety/**'],
  tripwires: 0, securityFindings: 0,
};
const noIssue: MergeFacts = { ...base };
delete noIssue.issue;
const everything: MergeFacts = {
  ...base, factoryRepo: true, repoAllows: false, prRepo: 'other/repo', issue: { ...issue, authorAssociation: 'NONE', injection: ['ignore previous'] },
  track: 'L', slices: 3, reusedSlices: 2, grants: ['g/a', 'g/b'], changedFiles: ['src/crit/x.ts', 'src/safety/y.ts'], tripwires: 1, securityFindings: 4,
};

const rows: [string, MergeFacts][] = [
  ['unchanged base', base],
  ['factoryRepo true', { ...base, factoryRepo: true }],
  ['repoAllows false', { ...base, repoAllows: false }],
  ['prRepo of another repo', { ...base, prRepo: 'other/repo' }],
  ['prRepo missing', { ...base, prRepo: undefined }],
  ['author CONTRIBUTOR', { ...base, issue: { ...issue, authorAssociation: 'CONTRIBUTOR' } }],
  ['author empty shows unknown', { ...base, issue: { ...issue, authorAssociation: '' } }],
  ['lowercase member is trusted', { ...base, issue: { ...issue, authorAssociation: 'member' } }],
  ['injection markers', { ...base, issue: { ...issue, injection: ['ignore previous', 'system:'] } }],
  ['track M', { ...base, track: 'M' }],
  ['slices 2', { ...base, slices: 2 }],
  ['reusedSlices 1', { ...base, reusedSlices: 1 }],
  ['grants of two paths', { ...base, grants: ['docs/**', 'scripts/**'] }],
  ['critical files, more than 3', { ...base, changedFiles: ['src/crit/a.ts', 'src/crit/b.ts', 'src/crit/c.ts', 'src/crit/d.ts'] }],
  ['protected files', { ...base, changedFiles: ['src/safety/p.ts'] }],
  ['tripwires 2', { ...base, tripwires: 2 }],
  ['securityFindings 1', { ...base, securityFindings: 1 }],
  ['several reasons', { ...base, track: 'M', slices: 2, tripwires: 2 }],
  ['every reason', everything],
  ['no issue', noIssue],
];

for (const [name, facts] of rows) {
  test(`merge policies match mergeDecision: ${name}`, T, () => {
    const expected = mergeDecision(facts);
    const request = mergeRequest(URL_, facts);
    const d = decide(all(), request);
    assert.deepEqual(d.errors, []);
    assert.equal(d.decision, expected.auto ? 'allow' : 'deny');
    if (!expected.auto) assert.deepEqual(reasonsOf(d, request), expected.reasons);
  });
}

test('merge policies: no issue gives only "not from an issue"', T, () => {
  const request = mergeRequest(URL_, noIssue);
  assert.deepEqual(reasonsOf(decide(all(), request), request), ['not from an issue']);
});

test('merge by a principal other than the integrator is denied', T, () => {
  const request = mergeRequest(URL_, base);
  assert.equal(decide(all(), { ...request, principal: { type: 'Agent', id: 'r/s/developer' } }).decision, 'deny');
});

const DEP = 'this work builds on other work items: merge the PRs of the work items it builds on first';
const GRANT = 'this work has path grants';
const CRIT = 'this work touches critical paths';
const TRACK = 'track ≥ M';
const startRows: [string[], string[], boolean, 'S' | 'M', string | null][] = [
  [[], [], false, 'S', null], [[], [], false, 'M', TRACK], [[], [], true, 'S', CRIT], [[], [], true, 'M', CRIT],
  [[], ['g'], false, 'S', GRANT], [[], ['g'], false, 'M', GRANT], [[], ['g'], true, 'S', GRANT], [[], ['g'], true, 'M', GRANT],
  [['w1'], [], false, 'S', DEP], [['w1'], [], false, 'M', DEP], [['w1'], [], true, 'S', DEP], [['w1'], [], true, 'M', DEP],
  [['w1'], ['g'], false, 'S', DEP], [['w1'], ['g'], false, 'M', DEP], [['w1'], ['g'], true, 'S', DEP], [['w1'], ['g'], true, 'M', DEP],
];

for (const [dependsOn, grants, touchesCriticalPaths, track, reason] of startRows) {
  test(`start policies: deps ${dependsOn.length}, grants ${grants.length}, critical ${touchesCriticalPaths}, track ${track}`, T, () => {
    const request = startRequest('w9', { track, approvalFrom: 'M', grants, dependsOn, touchesCriticalPaths });
    const d = decide(all(), request);
    assert.equal(d.decision, reason === null ? 'allow' : 'deny');
    assert.deepEqual(d.errors, []);
    assert.deepEqual(reasonsOf(d, request), reason === null ? [] : [reason]);
  });
}

const approve = (principal: { type: string; id: string }): PolicyRequest =>
  ({ principal, action: { type: 'Action', id: 'approve' }, resource: { type: 'Plan', id: 'w9' }, context: {}, entities: [] });

test('approve is allowed for User::"local" only', T, () => {
  assert.equal(decide(all(), approve({ type: 'User', id: 'local' })).decision, 'allow');
  assert.equal(decide(all(), approve({ type: 'Agent', id: 'r/s/developer' })).decision, 'deny');
  assert.equal(decide(all(), approve({ type: 'Factory', id: 'integrator' })).decision, 'deny');
});

test('each file decides only its own action', T, () => {
  const ids = (d: PolicyDecision) => d.policies.map((p) => p.id.split('.')[0]);
  assert.deepEqual([...new Set(ids(decide(all(), mergeRequest(URL_, base))))], ['merge']);
  assert.deepEqual([...new Set(ids(decide(all(), mergeRequest(URL_, everything))))], ['merge']);
  const start = startRequest('w9', { track: 'XL', approvalFrom: 'M', grants: ['g'], dependsOn: ['w'], touchesCriticalPaths: true });
  assert.deepEqual([...new Set(ids(decide(all(), start)))], ['start']);
  assert.deepEqual(ids(decide(all(), approve({ type: 'User', id: 'local' }))), ['approve']);
});

const pol = (id: string, reason?: string): Policy => ({
  id, effect: 'forbid', annotations: reason === undefined ? {} : { reason }, principal: { op: 'any' }, action: { op: 'any' },
  resource: { op: 'any' }, conditions: [], file: 't.cedar', line: 1,
});
const deny = (policies: Policy[], errors: PolicyDecision['errors'] = []): PolicyDecision => ({ decision: 'deny', policies, errors });
const req = (context: PolicyRequest['context']): PolicyRequest =>
  ({ principal: { type: 'User', id: 'local' }, action: { type: 'Action', id: 'x' }, resource: { type: 'X', id: 'y' }, context, entities: [] });

test('reasonsOf: an allow decision gives []', T, () => {
  assert.deepEqual(reasonsOf({ decision: 'allow', policies: [pol('p', 'r')], errors: [] }, req({})), []);
});

test('reasonsOf: fills in placeholders', T, () => {
  const ctx = req({ a: { b: 'x' }, l: ['p', 'q'], n: 3, v: '{track}', track: 'S' });
  assert.deepEqual(reasonsOf(deny([pol('1', '{a.b}')]), ctx), ['x']);
  assert.deepEqual(reasonsOf(deny([pol('2', 'list {l}')]), ctx), ['list p, q']);
  assert.deepEqual(reasonsOf(deny([pol('3', '{n}!')]), ctx), ['3!']);
  assert.deepEqual(reasonsOf(deny([pol('4', 'v={v}')]), ctx), ['v={track}']);
});

test('reasonsOf: missing, inherited and record placeholders stay as written', T, () => {
  const ctx = req({ a: { b: 'x' } });
  assert.deepEqual(reasonsOf(deny([pol('1', '{nope}'), pol('2', '{constructor}'), pol('3', '{a}')]), ctx), ['{nope}', '{constructor}', '{a}']);
});

test('reasonsOf: follows policy order, skips policies without reason, then lists errors', T, () => {
  const d = deny([pol('1', 'one'), pol('2'), pol('3', 'three')], [{ policy: 'e', message: 'boom' }]);
  assert.deepEqual(reasonsOf(d, req({})), ['one', 'three', 'policy e failed: boom']);
});

test('reasonsOf: a real error from a merge request without track ends with the merge.track failure', T, () => {
  const request = structuredClone(mergeRequest(URL_, base));
  delete request.context.track;
  const d = decide(all(), request);
  assert.equal(d.decision, 'deny');
  const err = d.errors.find((e) => e.policy === 'merge.track');
  assert.ok(err);
  assert.equal(reasonsOf(d, request).at(-1), `policy merge.track failed: ${err.message}`);
});

test('policy files parse with the required ids and no condition uses authorLabel', T, () => {
  const ids = (name: string) => load(name).map((p) => p.id);
  assert.deepEqual(ids('merge.cedar'), ['merge.from-issue', 'merge.no-issue', 'merge.factory-repo', 'merge.repo-off', 'merge.other-repo',
    'merge.author', 'merge.injection', 'merge.track', 'merge.slices', 'merge.reused', 'merge.grants', 'merge.critical', 'merge.protected',
    'merge.tripwires', 'merge.security', 'merge.test-corrections', 'merge.no-behaviour-change']);
  assert.deepEqual(ids('start.cedar'), ['start.dispatcher', 'start.dependencies', 'start.grants', 'start.critical', 'start.track', 'start.no-behaviour-change']);
  assert.deepEqual(ids('approve.cedar'), ['approve.user']);
  assert.ok(!JSON.stringify(all().map((p) => p.conditions)).includes('authorLabel'));
});
