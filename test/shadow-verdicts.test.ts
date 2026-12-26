import { test } from 'node:test';
import assert from 'node:assert/strict';
import { permits, shadowGates, shadowMerge, shadowStart, type Shadow } from '../src/agents/shadow.ts';
import { shadowCommands, shadowConnections } from '../src/agents/shadow-network.ts';
import type { GateResult } from '../src/safety/gates.ts';
import type { MergeFacts } from '../src/safety/merge-policy.ts';
import { loadPolicies, type PolicySet } from '../src/safety/policy/load.ts';
import { parsePolicies } from '../src/safety/policy/parse.ts';
import type { startRequest } from '../src/safety/policy/work-request.ts';
const T = { timeout: 10_000 };
const PR = 'https://github.com/owner/repo/pull/7';
const REPO = loadPolicies();
const small = (text: string): PolicySet => ({ policies: parsePolicies(text, 'small.cedar'), files: [], hash: 'small-hash' });
const readOnly = small('@id("only.read")\npermit (principal, action == Action::"read", resource);');
const permitAll = small('@id("x.all")\npermit (principal, action, resource);');
const erroring = small('@id("x.all") permit (principal, action, resource);\n@id("x.bad") forbid (principal, action, resource) when { context.nope };');
const broken = { policies: null, files: [], hash: 'broken' } as unknown as PolicySet;
const failPut = () => { throw new Error('disk full'); };
function harness(policies: PolicySet = REPO, put?: (c: string | Uint8Array) => string) {
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  const puts: (string | Uint8Array)[] = [];
  const record = (type: string, payload: Record<string, unknown>) => { events.push({ type, payload }); };
  const s: Shadow = { policies, record, blobs: { put: put ?? ((c) => { puts.push(c); return `blob-${puts.length}`; }) } };
  const of = (type: string) => events.filter((e) => e.type === type);
  return { s, events, puts, of };
}
const issue = { repo: 'owner/repo', number: 3, url: 'https://github.com/owner/repo/issues/3', authorAssociation: 'OWNER', injection: [] as string[] };
const lowRisk: MergeFacts = {
  issue, track: 'S', prRepo: 'owner/repo', factoryRepo: false, repoAllows: true, slices: 1, reusedSlices: 0,
  grants: [], changedFiles: ['src/a.ts'], criticalPaths: ['src/crit/**'], protectedPaths: ['src/safety/**'], tripwires: 0, securityFindings: 0,
};
const risky: MergeFacts = { ...lowRisk, track: 'M', slices: 2 };
const LOW = { auto: true, reasons: ['low risk'] };
const TRACK_M = { auto: false, reasons: ['track M is above S'] };
type StartFacts = Parameters<typeof startRequest>[1];
const plain: StartFacts = { track: 'S', approvalFrom: 'L', grants: [], dependsOn: [], touchesCriticalPaths: false };
const granted: StartFacts = { ...plain, grants: ['x/**'] };
test('shadowMerge returns today plus the policy ids when the policies agree', T, () => {
  assert.deepEqual(shadowMerge(harness().s, PR, lowRisk, LOW), { auto: true, reasons: ['low risk'], policies: ['merge.from-issue'] });
});
test('shadowMerge returns the refusal without today\'s low-risk reason when today.auto is true', T, () => {
  assert.deepEqual(shadowMerge(harness().s, PR, { ...lowRisk, slices: 2 }, LOW), { auto: false, reasons: ['2 slices (stacked PRs)'], policies: ['merge.slices'] });
});
test('shadowMerge puts today\'s reasons first, then the refusal reasons, each once', T, () => {
  assert.deepEqual(shadowMerge(harness().s, PR, risky, TRACK_M), { auto: false, reasons: ['track M is above S', '2 slices (stacked PRs)'], policies: ['merge.track', 'merge.slices'] });
});
test('shadowMerge passes today through when the policies permit', T, () => {
  const r = shadowMerge(harness(permitAll).s, PR, risky, TRACK_M);
  assert.deepEqual([r.auto, r.reasons], [false, ['track M is above S']]);
});
test('shadowMerge says no policy allows it when nothing permits merging', T, () => {
  const r = shadowMerge(harness(readOnly).s, PR, lowRisk, LOW);
  assert.deepEqual([r.auto, r.reasons], [false, ['no policy allows it']]);
});
test('shadowMerge says the policies could not be checked when decide throws', T, () => {
  assert.deepEqual(shadowMerge(harness(broken).s, PR, lowRisk, LOW), { auto: false, reasons: ['the policies could not be checked'], policies: [] });
});
test('shadowMerge says the policies could not be checked when blobs.put throws', T, () => {
  assert.deepEqual(shadowMerge(harness(REPO, failPut).s, PR, lowRisk, LOW), { auto: false, reasons: ['the policies could not be checked'], policies: [] });
});
test('shadowStart fallback reasons: read-only, broken policies and a throwing blobs.put', T, () => {
  assert.equal(shadowStart(harness(readOnly).s, 'w1', plain, undefined), 'no policy allows it');
  assert.equal(shadowStart(harness(broken).s, 'w1', plain, undefined), 'the policies could not be checked');
  assert.equal(shadowStart(harness(REPO, failPut).s, 'w1', plain, undefined), 'the policies could not be checked');
});
test('shadowStart returns the policies\' first refusal reason, today\'s reason first, or undefined', T, () => {
  assert.equal(shadowStart(harness().s, 'w1', granted, undefined), 'this work has path grants');
  assert.equal(shadowStart(harness().s, 'w1', granted, 'today'), 'today');
  assert.equal(shadowStart(harness().s, 'w1', plain, undefined), undefined);
});
const AGENT = { runId: 'run_abc', stageId: 'st_dev', role: 'developer' as const, driver: 'mock', looseShell: false };
const HOSTS = ['ok.invalid:8080'];
const ok = { host: 'ok.invalid', port: 8080, allowed: true };
const other = { host: 'other.invalid', port: 443, allowed: false };
const fifty = Array.from({ length: 50 }, (_, i) => ({ host: `h${i}.invalid`, port: 443, allowed: false }));
const callers = [['agent', { agent: AGENT }], ['install', { install: { stageId: 'st_inst' } }]] as const;
for (const [name, caller] of callers) {
  test(`shadowConnections (${name}) answers every connection and records only new targets`, T, () => {
    const h = harness();
    const observe = shadowConnections(h.s, caller);
    assert.deepEqual([observe(ok, HOSTS), observe(ok, HOSTS), observe(other, HOSTS), observe(other, HOSTS)], [true, true, false, false]);
    assert.equal(h.of('policy.decided').length, 2);
    assert.equal(observe(ok, []), false);
  });
  test(`shadowConnections (${name}) answers past the cap and overlong hosts without recording`, T, () => {
    const h = harness();
    const observe = shadowConnections(h.s, caller);
    fifty.forEach((c) => observe(c, HOSTS));
    const [events, puts] = [h.events.length, h.puts.length];
    const long = { host: `${'a'.repeat(250)}.invalid`, port: 443, allowed: false };
    assert.deepEqual([observe(ok, HOSTS), observe({ ...other, host: 'new.invalid' }, HOSTS), observe(long, HOSTS)], [true, false, false]);
    assert.deepEqual([h.events.length, h.puts.length], [events, puts]);
  });
}
for (const [name, policies] of [['read-only', readOnly], ['erroring', erroring], ['broken', broken]] as const) {
  test(`shadowConnections answers false under ${name} policies`, T, () => {
    const observe = shadowConnections(harness(policies).s, { agent: AGENT });
    assert.deepEqual([observe(ok, HOSTS), observe(ok, HOSTS)], [false, false]);
  });
}
test('shadowCommands answers permits of the decision and records every call', T, () => {
  const h = harness();
  const judgeRun = shadowCommands(h.s, AGENT, { shell: ['factory-run test'] });
  assert.deepEqual([judgeRun({ name: 'test', line: 'factory-run test', allowed: true }), judgeRun({ name: 'test', line: 'factory-run test --x', allowed: false }), judgeRun({ name: 'test', line: 'factory-run test', allowed: true })], [true, false, true]);
  assert.equal(h.of('policy.decided').length, 3);
  const under = (p: PolicySet) => shadowCommands(harness(p).s, AGENT, { shell: ['factory-run test'] })({ name: 'test', line: 'factory-run test', allowed: true });
  assert.deepEqual([under(readOnly), under(broken)], [false, false]);
});
const gate = (g: GateResult['gate']): GateResult => ({ gate: g, passed: false, detail: `${g} detail` });
test('shadowGates skips the protected-paths gate for the architect only', T, () => {
  const [architect, developer, scope] = [harness(), harness(), harness()];
  shadowGates(architect.s, { stageId: 's1', role: 'architect' }, [], [gate('protected-paths')]);
  shadowGates(developer.s, { stageId: 's1', role: 'developer' }, [], [gate('protected-paths')]);
  shadowGates(scope.s, { stageId: 's1', role: 'architect' }, [], [gate('scope')]);
  assert.deepEqual([architect.events.length, developer.of('policy.mismatch').length, scope.of('policy.mismatch').length], [0, 1, 1]);
});

// Added by hand: rules the tests above don't pin down.
test('permits needs a decision that allows and has no errors', T, () => {
  const allow = { decision: 'allow' as const, policies: [], errors: [] };
  assert.deepEqual([permits(allow), permits({ ...allow, decision: 'deny' }), permits({ ...allow, errors: [{ policy: 'p', message: 'm' }] }), permits(undefined)], [true, false, false, false]);
});
test('shadowMerge keeps a reason only today gives, ahead of the policies\' own', T, () => {
  const r = shadowMerge(harness().s, PR, { ...lowRisk, slices: 2 }, { auto: false, reasons: ['only today'] });
  assert.deepEqual([r.auto, r.reasons], [false, ['only today', '2 slices (stacked PRs)']]);
});
test('shadowConnections judges an overlong host by the hosts of that call, whatever today said', T, () => {
  const host = `${'a'.repeat(250)}.invalid`, observe = shadowConnections(harness().s, { agent: AGENT });
  assert.deepEqual([observe({ host, port: 443, allowed: true }, HOSTS), observe({ host, port: 443, allowed: false }, [`${host}:443`])], [false, true]);
});
test('a policy that fails is named in the refusal, with its error', T, () => {
  const h = harness(erroring).s, why = "policy x.bad failed: missing attribute 'nope'";
  assert.deepEqual(shadowMerge(h, PR, lowRisk, LOW), { auto: false, reasons: [why], policies: [] });
  assert.equal(shadowStart(h, 'w1', plain, undefined), why);
});
