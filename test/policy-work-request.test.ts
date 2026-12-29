import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeDecision, type MergeFacts } from '../src/safety/merge-policy.ts';
import { factoryPrincipal, type PolicyRequest } from '../src/safety/policy/request.ts';
import { mergeRequest, startRequest } from '../src/safety/policy/work-request.ts';
import { decide } from '../src/safety/policy/evaluate.ts';
import { loadPolicies } from '../src/safety/policy/load.ts';
import { reasonsOf } from '../src/safety/policy/reasons.ts';

const T = { timeout: 10_000 };
const URL = 'https://github.com/owner/repo/pull/7';
const ISSUE_URL = 'https://github.com/owner/repo/issues/zq-issue-991';
const issue = { repo: 'Owner/Repo', number: 3, url: ISSUE_URL, authorAssociation: 'member', injection: [] as string[] };
const base: MergeFacts = {
  issue, track: 'S', prRepo: 'owner/repo', factoryRepo: false, repoAllows: true, slices: 1, reusedSlices: 0,
  grants: [], changedFiles: ['src/a.ts'], criticalPaths: ['src/crit/**'], protectedPaths: ['src/safety/**'],
  tripwires: 0, securityFindings: 0,
};
const noIssue: MergeFacts = { ...base, issue: undefined };
delete noIssue.issue;
const startFacts = { track: 'M' as const, approvalFrom: 'M' as const, grants: ['g1', 'g2'], dependsOn: ['w1', 'w2', 'w3'], touchesCriticalPaths: true };
const MERGE_KEYS = ['criticalFileCount', 'criticalFiles', 'grantCount', 'grants', 'noBehaviourChange', 'protectedFileCount', 'protectedFiles', 'repoAllows', 'reusedSlices', 'sameRepo', 'securityFindings', 'slices', 'testCorrections', 'track', 'tripwires'];
const ctx = (r: PolicyRequest) => r.context as Record<string, unknown>;
const issueCtx = (r: PolicyRequest) => r.context.issue as { repo: string; authorAssociation: string; authorLabel: string; injectionMarkers: number };

test('mergeRequest: principal integrator, action merge, resource PR with only factoryRepo attr', T, () => {
  const r = mergeRequest(URL, { ...base, factoryRepo: true });
  assert.deepEqual(r.principal, { type: 'Factory', id: 'integrator' });
  assert.deepEqual(r.action, { type: 'Action', id: 'merge' });
  assert.deepEqual(r.resource, { type: 'PR', id: URL });
  assert.deepEqual(r.entities.find((e) => e.uid.type === 'PR'), { uid: { type: 'PR', id: URL }, attrs: { factoryRepo: true }, parents: [] });
  assert.deepEqual(r.entities.find((e) => e.uid.type === 'Factory'), factoryPrincipal('integrator'));
});

test('mergeRequest: context keys without issue have no issue key at all', T, () => {
  const r = mergeRequest(URL, noIssue);
  assert.deepEqual(Object.keys(r.context).sort(), MERGE_KEYS);
  assert.equal('issue' in r.context, false);
});

test('mergeRequest: context keys with issue add exactly issue', T, () => {
  assert.deepEqual(Object.keys(mergeRequest(URL, base).context).sort(), [...MERGE_KEYS.slice(0, 4), 'issue', ...MERGE_KEYS.slice(4)]);
});

test('mergeRequest: pass-through facts and grants copy with count', T, () => {
  const facts = { ...base, track: 'M', repoAllows: false, slices: 2, reusedSlices: 1, tripwires: 3, securityFindings: 4, grants: ['a', 'b'] };
  const c = ctx(mergeRequest(URL, facts));
  assert.deepEqual([c.track, c.repoAllows, c.slices, c.reusedSlices, c.tripwires, c.securityFindings], ['M', false, 2, 1, 3, 4]);
  assert.deepEqual(c.grants, ['a', 'b']);
  assert.notEqual(c.grants, facts.grants);
  assert.equal(c.grantCount, 2);
});

test('mergeRequest: critical and protected files keep first three in order and count all', T, () => {
  const changedFiles = ['x.md', 'src/crit/1.ts', 'src/safety/1.ts', 'src/crit/2.ts', 'y.md', 'src/safety/2.ts', 'src/crit/3.ts',
    'src/safety/3.ts', 'src/crit/4.ts', 'src/safety/4.ts', 'z.md', 'src/crit/5.ts', 'src/safety/5.ts'];
  const c = ctx(mergeRequest(URL, { ...base, changedFiles }));
  assert.deepEqual(c.criticalFiles, ['src/crit/1.ts', 'src/crit/2.ts', 'src/crit/3.ts']);
  assert.equal(c.criticalFileCount, 5);
  assert.deepEqual(c.protectedFiles, ['src/safety/1.ts', 'src/safety/2.ts', 'src/safety/3.ts']);
  assert.equal(c.protectedFileCount, 5);
});

test('mergeRequest: no matching files gives empty lists and zero counts', T, () => {
  const c = ctx(mergeRequest(URL, { ...base, changedFiles: ['docs/a.md', 'lib/b.ts'] }));
  assert.deepEqual([c.criticalFiles, c.criticalFileCount, c.protectedFiles, c.protectedFileCount], [[], 0, [], 0]);
});

const sameRepoCases: { name: string; facts: MergeFacts; expected: boolean }[] = [
  { name: 'case-insensitive match', facts: base, expected: true },
  { name: 'issue set, prRepo undefined', facts: { ...base, prRepo: undefined }, expected: false },
  { name: 'issue set, different prRepo', facts: { ...base, prRepo: 'other/repo' }, expected: false },
  { name: 'no issue, prRepo set', facts: noIssue, expected: false },
];
for (const c of sameRepoCases) {
  test(`mergeRequest sameRepo: ${c.name}`, T, () => {
    assert.equal(mergeRequest(URL, c.facts).context.sameRepo, c.expected);
  });
}

test('mergeRequest: issue context is redacted to repo, association, label and marker count', T, () => {
  // Joined here, so that an agent reading this file doesn't set off the injection tripwire.
  const markers = [['ignore', 'previous', 'instructions'].join(' '), 'system:'];
  const r = mergeRequest(URL, { ...base, issue: { ...issue, injection: markers } });
  assert.deepEqual(r.context.issue, { repo: 'Owner/Repo', authorAssociation: 'MEMBER', authorLabel: 'member', injectionMarkers: 2 });
  const s = JSON.stringify(r);
  assert.ok(!s.includes(ISSUE_URL));
  assert.ok(!s.includes('zq-issue-991'));
  assert.ok(!s.includes(markers[0]));
  assert.ok(!s.includes(markers[1]));
});

test('mergeRequest: empty authorAssociation gives empty association and unknown label', T, () => {
  const i = issueCtx(mergeRequest(URL, { ...base, issue: { ...issue, authorAssociation: '' } }));
  assert.equal(i.authorAssociation, '');
  assert.equal(i.authorLabel, 'unknown');
});

test('startRequest: dispatcher starts Plan with exact context', T, () => {
  const r = startRequest('wk_1', startFacts);
  assert.deepEqual(r.principal, { type: 'Factory', id: 'dispatcher' });
  assert.deepEqual(r.action, { type: 'Action', id: 'start' });
  assert.deepEqual(r.resource, { type: 'Plan', id: 'wk_1' });
  assert.deepEqual(r.entities.find((e) => e.uid.type === 'Plan'), { uid: { type: 'Plan', id: 'wk_1' }, attrs: {}, parents: [] });
  assert.deepEqual(r.context, { track: 'M', approvalFrom: 'M', trackNeedsApproval: true, grants: ['g1', 'g2'], grantCount: 2, dependencyCount: 3, touchesCriticalPaths: true, noBehaviourChange: false });
  assert.notEqual(r.context.grants, startFacts.grants);
});

const approvalCases = [
  { track: 'S', approvalFrom: 'M', expected: false },
  { track: 'M', approvalFrom: 'M', expected: true },
  { track: 'XL', approvalFrom: 'M', expected: true },
] as const;
for (const c of approvalCases) {
  test(`startRequest trackNeedsApproval: (${c.track}, ${c.approvalFrom}) is ${c.expected}`, T, () => {
    const r = startRequest('wk', { ...startFacts, track: c.track, approvalFrom: c.approvalFrom, touchesCriticalPaths: false });
    assert.equal(r.context.trackNeedsApproval, c.expected);
    assert.equal(r.context.touchesCriticalPaths, false);
  });
}

test('factoryPrincipal: dispatcher is a Factory entity with no attrs or parents', T, () => {
  assert.deepEqual(factoryPrincipal('dispatcher'), { uid: { type: 'Factory', id: 'dispatcher' }, attrs: {}, parents: [] });
});

const roundTrip = (x: unknown): unknown => JSON.parse(JSON.stringify(x));
const withMarkers: MergeFacts = { ...base, grants: ['g'], changedFiles: ['src/crit/a.ts'], issue: { ...issue, injection: ['system:'] } };
const plainCases: { name: string; run: () => { input: unknown; output: unknown } }[] = [
  { name: 'mergeRequest with issue', run: () => ({ input: withMarkers, output: mergeRequest(URL, withMarkers) }) },
  { name: 'mergeRequest without issue', run: () => ({ input: noIssue, output: mergeRequest(URL, noIssue) }) },
  { name: 'startRequest', run: () => ({ input: startFacts, output: startRequest('wk', startFacts) }) },
];
for (const c of plainCases) {
  test(`plain JSON and inputs unchanged: ${c.name}`, T, () => {
    const before = { merge: structuredClone(withMarkers), none: structuredClone(noIssue), start: structuredClone(startFacts) };
    const { output } = c.run();
    assert.deepStrictEqual(roundTrip(output), output);
    assert.deepStrictEqual({ merge: withMarkers, none: noIssue, start: startFacts }, before);
  });
}

const TC1 = 'tests changed after the developer reported a problem with them, in 1 slice(s)';
const decideMerge = (facts: MergeFacts) => {
  const request = mergeRequest(URL, facts);
  const d = decide(loadPolicies().policies, request);
  return { decision: d.decision, ids: d.policies.map((p) => p.id), reasons: reasonsOf(d, request), errors: d.errors };
};
const withoutCorrections: MergeFacts = base;

test('mergeRequest: testCorrections goes into the context', T, () => {
  assert.equal(ctx(mergeRequest(URL, { ...base, testCorrections: 2 })).testCorrections, 2);
});

test('mergeRequest: testCorrections 0 stays 0 in the context', T, () => {
  assert.equal(ctx(mergeRequest(URL, { ...base, testCorrections: 0 })).testCorrections, 0);
});

test('mergeRequest: missing testCorrections defaults to 0 in the context', T, () => {
  assert.equal(ctx(mergeRequest(URL, withoutCorrections)).testCorrections, 0);
});

test('Cedar merge: test corrections deny with only merge.test-corrections deciding', T, () => {
  const r = decideMerge({ ...base, testCorrections: 1 });
  assert.deepEqual(r, { decision: 'deny', ids: ['merge.test-corrections'], reasons: [TC1], errors: [] });
});

test('Cedar merge: every number of corrected slices denies, with the number in the reason', T, () => {
  const r = decideMerge({ ...base, testCorrections: 3 });
  assert.deepEqual([r.decision, r.ids, r.reasons], ['deny', ['merge.test-corrections'], [TC1.replace('in 1', 'in 3')]]);
});

test('Cedar merge: testCorrections 0 allows via merge.from-issue', T, () => {
  const r = decideMerge({ ...base, testCorrections: 0 });
  assert.deepEqual([r.decision, r.ids, r.errors], ['allow', ['merge.from-issue'], []]);
});

test('Cedar merge: missing testCorrections allows via merge.from-issue', T, () => {
  const r = decideMerge(withoutCorrections);
  assert.deepEqual([r.decision, r.ids, r.errors], ['allow', ['merge.from-issue'], []]);
});

test('Cedar merge: without an issue, test corrections leave only merge.no-issue deciding', T, () => {
  const r = decideMerge({ ...noIssue, testCorrections: 1 });
  assert.deepEqual(r, { decision: 'deny', ids: ['merge.no-issue'], reasons: ['not from an issue'], errors: [] });
});

const NBC = 'work without a behaviour change always needs a human review';

test('mergeRequest: noBehaviourChange true goes into the context', T, () => {
  assert.equal(ctx(mergeRequest(URL, { ...base, noBehaviourChange: true })).noBehaviourChange, true);
});

test('mergeRequest: missing noBehaviourChange defaults to false in the context', T, () => {
  assert.equal(ctx(mergeRequest(URL, base)).noBehaviourChange, false);
});

test('Cedar merge: no behaviour change denies with only merge.no-behaviour-change deciding', T, () => {
  const r = decideMerge({ ...base, noBehaviourChange: true });
  assert.deepEqual(r, { decision: 'deny', ids: ['merge.no-behaviour-change'], reasons: [NBC], errors: [] });
});

test('Cedar merge: noBehaviourChange false allows via merge.from-issue', T, () => {
  const r = decideMerge({ ...base, noBehaviourChange: false });
  assert.deepEqual([r.decision, r.ids, r.errors], ['allow', ['merge.from-issue'], []]);
});

test('Cedar merge: without an issue, noBehaviourChange true leaves only merge.no-issue deciding', T, () => {
  const r = decideMerge({ ...noIssue, noBehaviourChange: true });
  assert.deepEqual(r, { decision: 'deny', ids: ['merge.no-issue'], reasons: ['not from an issue'], errors: [] });
});

test('Cedar merge: without an issue, noBehaviourChange false leaves only merge.no-issue deciding', T, () => {
  const r = decideMerge({ ...noIssue, noBehaviourChange: false });
  assert.deepEqual(r, { decision: 'deny', ids: ['merge.no-issue'], reasons: ['not from an issue'], errors: [] });
});

test('Cedar merge: without an issue, missing noBehaviourChange leaves only merge.no-issue deciding', T, () => {
  const r = decideMerge(noIssue);
  assert.deepEqual(r, { decision: 'deny', ids: ['merge.no-issue'], reasons: ['not from an issue'], errors: [] });
});

type StartFacts = Parameters<typeof startRequest>[1];
const cleanStart: StartFacts = { track: 'S', approvalFrom: 'M', grants: [], dependsOn: [], touchesCriticalPaths: false };
const decideStart = (facts: StartFacts) => {
  const request = startRequest('wk_s', facts);
  const d = decide(loadPolicies().policies, request);
  return { decision: d.decision, ids: d.policies.map((p) => p.id), reasons: reasonsOf(d, request), errors: d.errors };
};
const NBC_START = 'this work must not change behaviour';

test('startRequest: noBehaviourChange true goes into the context', T, () => {
  assert.equal(ctx(startRequest('wk', { ...cleanStart, noBehaviourChange: true })).noBehaviourChange, true);
});

test('startRequest: missing noBehaviourChange defaults to false in the context', T, () => {
  assert.equal(ctx(startRequest('wk', cleanStart)).noBehaviourChange, false);
});

test('Cedar start: no behaviour change denies with only start.no-behaviour-change deciding', T, () => {
  const r = decideStart({ ...cleanStart, noBehaviourChange: true });
  assert.deepEqual(r, { decision: 'deny', ids: ['start.no-behaviour-change'], reasons: [NBC_START], errors: [] });
});

test('Cedar start: with no behaviour change, a dependency leaves only start.dependencies deciding', T, () => {
  const r = decideStart({ ...cleanStart, noBehaviourChange: true, dependsOn: ['w1'] });
  assert.deepEqual(r, { decision: 'deny', ids: ['start.dependencies'], reasons: ['this work builds on other work items: merge the PRs of the work items it builds on first'], errors: [] });
});

test('Cedar start: with no behaviour change, a grant leaves only start.grants deciding', T, () => {
  const r = decideStart({ ...cleanStart, noBehaviourChange: true, grants: ['g'] });
  assert.deepEqual(r, { decision: 'deny', ids: ['start.grants'], reasons: ['this work has path grants'], errors: [] });
});

test('Cedar start: with no behaviour change, a critical path leaves only start.critical deciding', T, () => {
  const r = decideStart({ ...cleanStart, noBehaviourChange: true, touchesCriticalPaths: true });
  assert.deepEqual(r, { decision: 'deny', ids: ['start.critical'], reasons: ['this work touches critical paths'], errors: [] });
});

test('Cedar start: with no behaviour change, a track that needs approval leaves only start.track deciding', T, () => {
  const r = decideStart({ ...cleanStart, noBehaviourChange: true, track: 'M' });
  assert.deepEqual(r, { decision: 'deny', ids: ['start.track'], reasons: ['track ≥ M'], errors: [] });
});

test('Cedar start: noBehaviourChange false permits clean facts via start.dispatcher', T, () => {
  const r = decideStart({ ...cleanStart, noBehaviourChange: false });
  assert.deepEqual([r.decision, r.ids, r.errors], ['allow', ['start.dispatcher'], []]);
});

test('Cedar start: missing noBehaviourChange permits clean facts via start.dispatcher', T, () => {
  const r = decideStart(cleanStart);
  assert.deepEqual([r.decision, r.ids, r.errors], ['allow', ['start.dispatcher'], []]);
});

const TRUSTED = ['OWNER','MEMBER', 'COLLABORATOR'];
const autoMergeAllowed = (r: PolicyRequest): boolean => {
  const c = ctx(r);
  const i = c.issue as { authorAssociation: string; injectionMarkers: number } | undefined;
  return i !== undefined && r.entities.some((e) => e.uid.type === 'PR' && e.attrs.factoryRepo === false)
    && c.repoAllows === true && c.sameRepo === true && TRUSTED.includes(i.authorAssociation) && ['XS', 'S'].includes(c.track as string)
    && c.slices === 1 && c.reusedSlices === 0 && c.grantCount === 0 && c.criticalFileCount === 0 && c.protectedFileCount === 0
    && c.tripwires === 0 && c.securityFindings === 0 && i.injectionMarkers === 0;
};
const decisionRows: { name: string; facts: MergeFacts }[] = [
  { name: 'allowing row', facts: base },
  { name: 'no issue', facts: noIssue },
  { name: 'factoryRepo true', facts: { ...base, factoryRepo: true } },
  { name: 'repoAllows false', facts: { ...base, repoAllows: false } },
  { name: 'prRepo missing', facts: { ...base, prRepo: undefined } },
  { name: 'prRepo different', facts: { ...base, prRepo: 'other/repo' } },
  { name: 'both repos blank', facts: { ...base, prRepo: '', issue: { ...issue, repo: '' } } },
  { name: 'author CONTRIBUTOR', facts: { ...base, issue: { ...issue, authorAssociation: 'CONTRIBUTOR' } } },
  { name: 'author empty', facts: { ...base, issue: { ...issue, authorAssociation: '' } } },
  { name: 'injection markers', facts: { ...base, issue: { ...issue, injection: ['system:'] } } },
  { name: 'track M', facts: { ...base, track: 'M' } },
  { name: 'slices 2', facts: { ...base, slices: 2 } },
  { name: 'reusedSlices 1', facts: { ...base, reusedSlices: 1 } },
  { name: 'one grant', facts: { ...base, grants: ['src/x/**'] } },
  { name: 'critical file', facts: { ...base, changedFiles: ['src/a.ts', 'src/crit/x.ts'] } },
  { name: 'protected file', facts: { ...base, changedFiles: ['src/safety/x.ts'] } },
  { name: 'tripwires 1', facts: { ...base, tripwires: 1 } },
  { name: 'securityFindings 1', facts: { ...base, securityFindings: 1 } },
];
for (const row of decisionRows) {
  test(`mergeRequest predicate agrees with mergeDecision: ${row.name}`, T, () => {
    const expected = row.name === 'allowing row';
    assert.equal(mergeDecision(row.facts).auto, expected);
    assert.equal(autoMergeAllowed(mergeRequest(URL, row.facts)), expected);
  });
}
