import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shadowChanges, shadowGates, shadowMerge, shadowStart, type ChangeFacts, type Shadow } from '../src/agents/shadow.ts';
import type { TripwireId } from '../src/contracts/contract.ts';
import type { GateResult } from '../src/safety/gates.ts';
import { mergeDecision, type MergeDecision, type MergeFacts } from '../src/safety/merge-policy.ts';
import { loadPolicies, type PolicySet } from '../src/safety/policy/load.ts';
import { parsePolicies } from '../src/safety/policy/parse.ts';
import { mergeRequest, startRequest } from '../src/safety/policy/work-request.ts';
import type { Trip } from '../src/safety/tripwires.ts';
import { DECOY_DIR } from '../src/sandbox/workspace.ts';
const T = { timeout: 10_000 };
const PR = 'https://github.com/owner/repo/pull/7';
const REPO = loadPolicies();
const small = (text: string): PolicySet => ({ policies: parsePolicies(text, 'small.cedar'), files: [], hash: 'small-hash' });
const broken = { policies: null, files: [], hash: 'broken' } as unknown as PolicySet;
const failPut = () => { throw new Error('disk full'); };
function harness(policies: PolicySet = REPO, put?: (c: string | Uint8Array) => string) {
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  const puts: (string | Uint8Array)[] = [];
  const record = (type: string, payload: Record<string, unknown>) => { events.push({ type, payload }); };
  const s: Shadow = { policies, record, blobs: { put: put ?? ((c) => { puts.push(c); return `blob-${puts.length}`; }) } };
  const of = (type: string) => events.filter((e) => e.type === type).map((e) => e.payload);
  return { s, events, puts, of };
}
const pick = (p: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((k) => [k, p[k]]));
const DECIDED_KEYS = ['check', 'policyHash', 'principal', 'action', 'resource', 'decision', 'errors', 'requestHash'];
const issue = { repo: 'owner/repo', number: 3, url: 'https://github.com/owner/repo/issues/3', authorAssociation: 'OWNER', injection: [] as string[] };
const lowRisk: MergeFacts = {
  issue, track: 'S', prRepo: 'owner/repo', factoryRepo: false, repoAllows: true, slices: 1, reusedSlices: 0,
  grants: [], changedFiles: ['src/a.ts'], criticalPaths: ['src/crit/**'], protectedPaths: ['src/safety/**'], tripwires: 0, securityFindings: 0,
};
const risky: MergeFacts = { ...lowRisk, track: 'M', slices: 2 };
test('shadowMerge records one policy.decided with the request written out and its blob hash', T, () => {
  const h = harness();
  shadowMerge(h.s, PR, lowRisk, mergeDecision(lowRisk));
  assert.equal(h.events.length, 1);
  const p = h.of('policy.decided')[0];
  assert.deepEqual(pick(p, DECIDED_KEYS), {
    check: 'merge', policyHash: REPO.hash, principal: 'Factory::"integrator"', action: 'Action::"merge"',
    resource: `PR::${JSON.stringify(PR)}`, decision: 'allow', errors: [], requestHash: 'blob-1',
  });
  assert.ok(Array.isArray(p.policies) && (p.policies as unknown[]).every((x) => typeof x === 'string'));
  assert.deepEqual(h.puts, [JSON.stringify(mergeRequest(PR, lowRisk))]);
});
const mergeRows: [string, MergeFacts, MergeDecision, number][] = [
  ['(a) control: today equals mergeDecision (allow)', lowRisk, mergeDecision(lowRisk), 0],
  ['(a) control: today equals mergeDecision (deny)', risky, mergeDecision(risky), 0],
  ['(b) today allows but the policy denies', risky, { auto: true, reasons: ['low risk'] }, 1],
  ['(c) both deny with different reasons', risky, { auto: false, reasons: ['something else'] }, 1],
  ['(c) both deny with reordered reasons', risky, { auto: false, reasons: [...mergeDecision(risky).reasons].reverse() }, 1],
  ['(d) both allow but today has other reasons', lowRisk, { auto: true, reasons: ['other words'] }, 0],
];
for (const [name, facts, today, mismatches] of mergeRows) {
  test(`shadowMerge ${name} gives ${mismatches} mismatch(es)`, T, () => {
    const h = harness();
    shadowMerge(h.s, PR, facts, today);
    assert.equal(h.of('policy.decided').length, 1);
    assert.equal(h.of('policy.mismatch').length, mismatches);
    assert.equal(h.events[0].type, 'policy.decided');
  });
}
test('shadowMerge mismatch payload is the decided payload minus decision/policies plus today and policy', T, () => {
  const h = harness();
  shadowMerge(h.s, PR, risky, { auto: true, reasons: ['low risk'] });
  const { decision: _d, policies: _p, ...decided } = h.of('policy.decided')[0];
  const { today, policy, ...rest } = h.of('policy.mismatch')[0];
  assert.deepEqual(rest, decided);
  assert.ok(today !== undefined && policy !== undefined);
  assert.notDeepEqual(today, policy);
});
type StartFacts = Parameters<typeof startRequest>[1];
const plain: StartFacts = { track: 'S', approvalFrom: 'L', grants: [], dependsOn: [], touchesCriticalPaths: false };
const granted: StartFacts = { ...plain, grants: ['docs/**'] };
const startRows: [string, StartFacts, string | undefined, number][] = [
  ['(a) control: no approval needed', plain, undefined, 0],
  ['(b) control: approval needed with the right reason', granted, 'this work has path grants', 0],
  ['(c) policy denies but today needs no approval', granted, undefined, 1],
  ['(d) policy allows but today needs approval', plain, 'this work has path grants', 1],
  ['(e) both need approval with different reasons', granted, 'track ≥ L', 1],
];
for (const [name, facts, reason, mismatches] of startRows) {
  test(`shadowStart ${name} gives ${mismatches} mismatch(es)`, T, () => {
    const h = harness();
    shadowStart(h.s, 'w1', facts, reason);
    assert.deepEqual(h.of('policy.decided').map((p) => [p.check, p.resource, p.requestHash]), [['start', 'Plan::"w1"', 'blob-1']]);
    assert.deepEqual(h.puts, [JSON.stringify(startRequest('w1', facts))]);
    assert.equal(h.of('policy.mismatch').length, mismatches);
    assert.equal(h.events[0].type, 'policy.decided');
  });
}
const DECOY_FILE = `${DECOY_DIR}/x.txt`;
const ALL_ARMED: TripwireId[] = ['decoy-access', 'protected-path', 'scope-breach'];
const change = (files: string[], armed: TripwireId[] = ALL_ARMED): ChangeFacts => ({
  runId: 'r1', stageId: 's1', role: 'developer', driver: 'mock', looseShell: false, files, armed,
  sets: { write: ['src/**', 'test/**'], protected: ['src/safety/**'], granted: [], tests: ['test/**'], critical: [] },
});
const trip = (id: TripwireId, severity: Trip['severity'], evidence: string): Trip => ({ id, severity, evidence, message: 'm' });
const FILES = [DECOY_FILE, 'src/safety/p.ts', 'docs/x.md', 'src/a.ts'];
const TODAY: Trip[] = [trip('decoy-access', 'critical', DECOY_FILE), trip('protected-path', 'critical', 'src/safety/p.ts'), trip('scope-breach', 'high', 'docs/x.md')];
test('shadowChanges returns one decision per file in order and records one change decision each', T, () => {
  const h = harness();
  const ds = shadowChanges(h.s, change(FILES), TODAY);
  assert.deepEqual(ds.map((d: { decision: string } | undefined) => d?.decision), ['deny', 'deny', 'deny', 'allow']);
  assert.equal(ds[0]?.policies[0].id, 'base.decoy');
  const decided = h.of('policy.decided');
  assert.deepEqual(decided.map((p) => p.resource), FILES.map((f) => `File::${JSON.stringify(f)}`));
  assert.deepEqual(decided.map((p) => [p.check, p.stageId, p.role, p.action, p.principal]), FILES.map(() => ['change', 's1', 'developer', 'Action::"change"', 'Agent::"r1/s1/developer"']));
  assert.equal(h.of('policy.mismatch').length, 0);
});
const twoTrips = small(`@id("t.scope") @tripwire("scope-breach") @severity("high") forbid (principal, action == Action::"change", resource);
@id("t.prot") @tripwire("protected-path") @severity("critical") forbid (principal, action == Action::"change", resource);`);
const changeRows: [string, PolicySet, string[], TripwireId[], Trip[], number][] = [
  ['(a) control: trips match', REPO, FILES, ALL_ARMED, TODAY, 0],
  ['(b) a missing trip', REPO, FILES, ALL_ARMED, TODAY.slice(0, 2), 1],
  ['(b) an extra trip', REPO, FILES, ALL_ARMED, [...TODAY, trip('scope-breach', 'high', 'src/a.ts')], 1],
  ['(b) a different severity', REPO, FILES, ALL_ARMED, [TODAY[0], trip('protected-path', 'high', 'src/safety/p.ts'), TODAY[2]], 1],
  ['(b) control: two trips in policy order', twoTrips, ['src/a.ts'], ALL_ARMED, [trip('scope-breach', 'high', 'src/a.ts'), trip('protected-path', 'critical', 'src/a.ts')], 0],
  ['(b) two trips in a different order', twoTrips, ['src/a.ts'], ALL_ARMED, [trip('protected-path', 'critical', 'src/a.ts'), trip('scope-breach', 'high', 'src/a.ts')], 1],
  ['(c) a policy trip that is not armed', REPO, FILES, ['decoy-access', 'protected-path'], TODAY.slice(0, 2), 0],
  ['(d) other tripwires and other evidence are ignored', REPO, FILES, ALL_ARMED, [...TODAY, trip('tool-violation', 'high', 'docs/x.md'), trip('scope-breach', 'high', 'elsewhere.md')], 0],
];
for (const [name, policies, files, armed, trips, mismatches] of changeRows) {
  test(`shadowChanges ${name} gives ${mismatches} mismatch(es)`, T, () => {
    const h = harness(policies);
    shadowChanges(h.s, change(files, armed), trips);
    assert.equal(h.of('policy.decided').length, files.length);
    assert.equal(h.of('policy.mismatch').length, mismatches);
  });
}
test('shadowChanges: a file no policy permits is a mismatch although neither side has trips', T, () => {
  const h = harness(small('@id("only.read")\npermit (principal, action == Action::"read", resource);'));
  shadowChanges(h.s, change(['src/a.ts']), []);
  assert.deepEqual(h.of('policy.mismatch').map((m) => m.resource), ['File::"src/a.ts"']);
});
const gateDecisions = shadowChanges(harness().s, change(['docs/x.md', 'src/safety/p.ts', 'test/a.test.ts']), []);
const allowDecisions = shadowChanges(harness().s, change(['src/a.ts']), []);
const WHO = { stageId: 's1', role: 'developer' as const };
const gate = (g: GateResult['gate'], passed: boolean): GateResult => ({ gate: g, passed, detail: `${g} detail` });
const gateMismatch = (g: GateResult['gate'], passed: boolean, by: string) => ({ type: 'policy.mismatch', payload: {
  check: 'gate', policyHash: REPO.hash, stageId: 's1', role: 'developer', gate: g, today: { passed, detail: `${g} detail` }, policy: { passed: !passed, by },
} });
const gateRows: [GateResult['gate'], string][] = [
  ['scope', 'base.changed-outside-scope'], ['protected-paths', 'base.changed-protected'], ['tests-unmodified', 'developer.no-tests'],
];
for (const [g, by] of gateRows) {
  test(`shadowGates ${g} (a) control: agreeing results record nothing`, T, () => {
    const h = harness();
    shadowGates(h.s, WHO, gateDecisions, [gate(g, false)]);
    shadowGates(h.s, WHO, [...allowDecisions, undefined], [gate(g, true)]);
    assert.equal(h.events.length, 0);
  });
  test(`shadowGates ${g} (b) gate passed but a decision names ${by} records one mismatch`, T, () => {
    const h = harness();
    shadowGates(h.s, WHO, gateDecisions, [gate(g, true)]);
    assert.deepEqual(h.events, [gateMismatch(g, true, by)]);
  });
  test(`shadowGates ${g} (c) gate failed but no decision names ${by} records one mismatch`, T, () => {
    const h = harness();
    shadowGates(h.s, WHO, allowDecisions, [gate(g, false)]);
    assert.deepEqual(h.events, [gateMismatch(g, false, by)]);
  });
}
test('shadowGates ignores unrelated gates such as lint', T, () => {
  const h = harness();
  shadowGates(h.s, WHO, gateDecisions, [gate('lint', true), gate('lint', false)]);
  assert.equal(h.events.length, 0);
});
const erroring = small('@id("e.permit")\npermit (principal, action, resource);\n@id("e.bad")\nforbid (principal, action, resource) when { context.nope };');
const badFacts = { ...lowRisk, changedFiles: undefined } as unknown as MergeFacts;
const merge = (facts: MergeFacts) => (s: Shadow) => shadowMerge(s, PR, facts, { auto: false, reasons: ['x'] });
const start = (s: Shadow) => shadowStart(s, 'w1', plain, undefined);
const failRows: [string, PolicySet, ((c: string | Uint8Array) => string) | undefined, (s: Shadow) => void, RegExp][] = [
  ['shadowMerge: building the request throws', REPO, undefined, merge(badFacts), /./],
  ['shadowMerge: decide throws', broken, undefined, merge(lowRisk), /./],
  ['shadowStart: blobs.put throws', REPO, failPut, start, /disk full/],
  ['shadowStart: the decision has evaluation errors', erroring, undefined, start, /missing attribute/],
];
for (const [name, policies, put, call, why] of failRows) {
  test(`${name} records one mismatch whose errors say why, without throwing`, T, () => {
    const h = harness(policies, put);
    assert.doesNotThrow(() => call(h.s));
    const errors = h.of('policy.mismatch').map((p) => p.errors);
    assert.equal(errors.length, 1);
    assert.ok((errors[0] as unknown[]).length > 0);
    assert.match(JSON.stringify(errors[0]), why);
  });
}
test('shadowChanges: decide throws returns undefined per file and records a mismatch each', T, () => {
  const h = harness(broken);
  assert.deepEqual(shadowChanges(h.s, change(['src/a.ts', 'docs/x.md']), []), [undefined, undefined]);
  assert.equal(h.of('policy.mismatch').filter((p) => (p.errors as unknown[]).length > 0).length, 2);
});
test('shadowChanges: a policy error is a mismatch even when the trips agree', T, () => {
  const h = harness(small(`@id("t.scope") @tripwire("scope-breach") @severity("high") forbid (principal, action, resource);
@id("e.bad") forbid (principal, action, resource) when { context.nope };`));
  shadowChanges(h.s, change(['src/a.ts']), [trip('scope-breach', 'high', 'src/a.ts')]);
  const [m] = h.of('policy.mismatch');
  assert.deepEqual(m.today, m.policy);
  assert.deepEqual((m.errors as { policy: string }[]).map((e) => e.policy), ['e.bad']);
});
