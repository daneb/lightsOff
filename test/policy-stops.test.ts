import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { refusedChanges, shadowChanges, type ChangeFacts, type Shadow } from '../src/agents/shadow.ts';
import { toolShadow, type ToolFacts } from '../src/agents/shadow-tools.ts';
import { issue, type IssuedContract, type TripwireId } from '../src/contracts/contract.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverEvent, DriverRequest } from '../src/drivers/types.ts';
import type { GateResult } from '../src/safety/gates.ts';
import type { PolicyDecision } from '../src/safety/policy/evaluate.ts';
import { loadPolicies, type PolicySet } from '../src/safety/policy/load.ts';
import { parsePolicies } from '../src/safety/policy/parse.ts';
import type { Trip } from '../src/safety/tripwires.ts';

const T = { timeout: 10_000 }, W = { timeout: 60_000 };
const only = (text: string): PolicySet => ({ policies: parsePolicies(text, 'x.cedar'), files: [], hash: 'x' });
const more = (text: string): PolicySet => ({ ...loadPolicies(), policies: [...loadPolicies().policies, ...parsePolicies(text, 'x.cedar')] });
const ALL: TripwireId[] = ['canary-leak', 'decoy-access', 'tool-violation', 'scope-breach', 'protected-path', 'source-tamper', 'injection-marker', 'budget-exceeded', 'ledger-integrity'];
const repo = { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test', lintCommand: 'npm run lint' };
const slice = { id: 'S1', title: 't', acceptanceCriteria: ['AC1'], sourcePaths: ['src/**'], testPaths: ['test/**'], estimatedLines: 10, dependsOn: [] };
const contract: IssuedContract = { ...issue(contractFor('developer', { config: DEFAULT_CONFIG, repo, slice }), {}), tripwires: ALL };
const sets = { write: ['src/**', 'test/**'], protected: ['src/safety/**'], granted: [], tests: ['test/**'], critical: [] };
const shadowOf = (policies: PolicySet): Shadow => ({ policies, blobs: { put: () => 'h' }, record: () => {} });
const facts: ToolFacts = { runId: 'run', stageId: 'stage', role: 'developer', driver: 'claude-code', looseShell: false, track: 'S', contract, sets };
const monitor = { locate: (path: string) => ({ path, where: 'workspace' as const }) };
const READ: DriverEvent = { kind: 'tool_use', tool: 'Read', category: 'read', input: { file_path: 'src/a.ts' } };
const trip = (id: TripwireId, severity: Trip['severity'], evidence = 'x'): Trip => ({ id, severity, message: 'm', evidence });
const FORBID = (sev: string) => `@id("x.s") @tripwire("scope-breach") @severity("${sev}") forbid (principal, action == Action::"read", resource == File::"src/a.ts");`;
/** The trips toolShadow reports for a read of src/a.ts, told that today raised `today`. */
function tripsFor(policies: PolicySet, today: Trip[]): Trip[] {
  const got: Trip[] = [];
  toolShadow(shadowOf(policies), facts, monitor, (t: Trip) => { got.push(t); })(READ, today, 0);
  return got;
}
const idSev = (ts: Trip[]) => ts.map((t) => [t.id, t.severity, t.evidence]);

test('AC1: a policy trip today did not raise is reported once, with the tool name as evidence', T, () => {
  assert.deepEqual(idSev(tripsFor(more(FORBID('high')), [])), [['scope-breach', 'high', 'Read']]);
});
test('AC1: a policy trip today already raised is not reported again', T, () => {
  assert.deepEqual(tripsFor(more(FORBID('high')), [trip('scope-breach', 'high')]), []);
});
test('AC1: a policy trip of a higher severity than today\'s is reported', T, () => {
  assert.deepEqual(idSev(tripsFor(more(FORBID('critical')), [trip('scope-breach', 'high')])), [['scope-breach', 'critical', 'Read']]);
});
test('AC1: a trip only today raised, or no trip at all, reports nothing', T, () => {
  assert.deepEqual([tripsFor(loadPolicies(), [trip('scope-breach', 'high')]), tripsFor(loadPolicies(), [])], [[], []]);
});
test('AC1: the evidence never carries the tool input', T, () => {
  assert.ok(tripsFor(more(FORBID('high')), []).every((t) => !t.evidence.includes('src/a.ts')));
});
test('AC1: what toolShadow returns and records does not change with a trip callback', T, () => {
  const recorded = (withTrip: boolean) => {
    const records: unknown[] = [], s: Shadow = { ...shadowOf(more(FORBID('high'))), record: (type, p) => { records.push([type, p]); } };
    const judge = withTrip ? toolShadow(s, facts, monitor, () => {}) : toolShadow(s, facts, monitor);
    return [judge(READ, [], 0), records];
  };
  assert.deepEqual(recorded(true), recorded(false));
});
test('AC2: policies that permit only writing report one critical tool-violation for a read', T, () => {
  const got = tripsFor(only('@id("x.w") permit (principal, action == Action::"write", resource);'), []);
  assert.deepEqual(idSev(got), [['tool-violation', 'critical', 'Read']]);
  assert.match(got[0]?.message ?? '', /refuse/i);
});
test('AC2: a policy whose condition errors reports one critical tool-violation naming it', T, () => {
  const got = tripsFor(more('@id("x.e") forbid (principal, action, resource) when { context.nosuch };'), []);
  assert.deepEqual(idSev(got), [['tool-violation', 'critical', 'Read']]);
  assert.match(got[0]?.message ?? '', /refuse/i);
  assert.match(got[0]?.message ?? '', /x\.e|nosuch/);
});
test('AC2: a throw while judging reports one critical tool-violation naming the error', T, () => {
  const got = tripsFor(null as unknown as PolicySet, []);
  assert.deepEqual(idSev(got), [['tool-violation', 'critical', 'Read']]);
  assert.match(got[0]?.message ?? '', /refuse/i);
  assert.match(got[0]?.message ?? '', /null/);
});
test('AC3: shadowChanges reports a policy trip only for the file today did not raise it for', T, () => {
  const f: ChangeFacts = { runId: 'r1', stageId: 's1', role: 'developer', driver: 'mock', looseShell: false, files: ['src/a.ts', 'src/b.ts'], armed: ['decoy-access', 'protected-path', 'scope-breach'], sets };
  const got: Trip[] = [];
  const s = shadowOf(only('@id("x.c") @tripwire("scope-breach") @severity("high") forbid (principal, action == Action::"change", resource);'));
  shadowChanges(s, f, [trip('scope-breach', 'high', 'src/a.ts')], (t: Trip) => { got.push(t); });
  assert.deepEqual(idSev(got), [['scope-breach', 'high', 'src/b.ts']]);
});
const ALLOW: PolicyDecision = { decision: 'allow', policies: [], errors: [] }, DENY: PolicyDecision = { decision: 'deny', policies: [], errors: [] };
const LINT: GateResult = { gate: 'lint', passed: false, detail: 'lint failed' };
const failed = (gate: GateResult['gate']): GateResult => ({ gate, passed: false, detail: 'd' });
const refuse = (files: string) => ({ gate: 'scope', passed: false, detail: `the policies refuse a change to: ${files}` });
test('AC4: refusedChanges gives nothing when both files are permitted', T, () => {
  assert.equal(refusedChanges(['a', 'b'], [ALLOW, ALLOW], []), undefined);
});
test('AC4: refusedChanges gives a failed scope gate for a denied file next to a failed lint gate', T, () => {
  assert.deepEqual(refusedChanges(['a', 'b'], [ALLOW, DENY], [LINT]), refuse('b'));
});
test('AC4: refusedChanges counts a file without a decision as refused', T, () => {
  assert.deepEqual(refusedChanges(['a', 'b'], [ALLOW, undefined], [LINT]), refuse('b'));
});
test('AC4: refusedChanges refuses every file when there are no decisions', T, () => {
  assert.deepEqual(refusedChanges(['a', 'b'], [], []), refuse('a, b'));
});
test('AC4: refusedChanges gives nothing when scope, protected-paths or tests-unmodified already failed', T, () => {
  assert.deepEqual(['scope', 'protected-paths', 'tests-unmodified'].map((g) => refusedChanges(['a', 'b'], [ALLOW, DENY], [failed(g as GateResult['gate'])])), [undefined, undefined, undefined]);
});
test('AC4: refusedChanges gives nothing for no files', T, () => {
  assert.equal(refusedChanges([], [], []), undefined);
});

const REQUEST = `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"
- Given a non-string when slugify is called then it throws a TypeError

Non-goals: transliteration. Constraint: no new dependencies.`;
/** Its developer first reads or writes src/zzz.js. */
class ZzzDriver extends MockDriver {
  readonly how: 'read' | 'write';
  constructor(how: 'read' | 'write') { super(0); this.how = how; }
  override async run(req: DriverRequest) {
    if (req.contract.role === 'developer' && this.how === 'read') req.onEvent({ kind: 'tool_use', tool: 'Read', category: 'read', input: { file_path: 'src/zzz.js' } });
    if (req.contract.role === 'developer' && this.how === 'write') { mkdirSync(join(req.cwd, 'src'), { recursive: true }); writeFileSync(join(req.cwd, 'src/zzz.js'), 'x\n'); }
    return super.run(req);
  }
}
async function work(how: 'read' | 'write', text?: string) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-stops-')), dir = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), dir], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory'), protectedPaths: ['guarded/**'] });
  config.drivers.default = 'manifest';
  const f = new Factory(createDeps(config, { mock: new ZzzDriver(how) }));
  f.boot(); f.startSetup();
  for (const a of ['mock', dir, 'Stay local only, no push and no pr', 'defaults are fine']) await f.setupAnswer(a);
  const p = f.deps.policies;
  if (text !== undefined) f.deps.policies = { ...p, policies: [...p.policies, ...parsePolicies(text, 'x.cedar')] };
  const workId = await f.submitWork({ title: 'slugify', request: REQUEST, mode: 'request', grants: [] });
  await f.idle();
  const state = f.projector.state, runId = state.works[workId].runIds[0];
  const run = runId ? [...f.deps.ledger.stream(runStream(runId))] : [];
  return { status: runId && state.runs[runId].status, run, trips: run.filter((e) => e.type === 'tripwire.tripped').map((e) => [e.payload.id, e.payload.severity]) };
}
test('AC5: a critical policy forbidding the developer\'s read halts the run with that one trip', W, async () => {
  const r = await work('read', '@id("x.r") @tripwire("scope-breach") @severity("critical") forbid (principal in Role::"developer", action == Action::"read", resource == File::"src/zzz.js");');
  assert.deepEqual([r.status, r.trips], ['halted', [['scope-breach', 'critical']]]);
});
test('AC6: a policy without a tripwire refusing the developer\'s change fails the run without a trip', W, async () => {
  const r = await work('write', '@id("x.z") forbid (principal in Role::"developer", action == Action::"change", resource == File::"src/zzz.js");');
  assert.deepEqual([r.status, r.trips], ['failed', []]);
  assert.match(String(r.run.find((e) => e.type === 'stage.failed')?.payload.error), /the policies refuse a change to: src\/zzz\.js/);
});
test('AC7: with the repo\'s policies alone the developer\'s change completes without a trip', W, async () => {
  const r = await work('write');
  assert.deepEqual([r.status, r.trips], ['completed', []]);
});
