import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import type { Shadow } from '../src/agents/shadow.ts';
import { toolShadow, type ToolFacts } from '../src/agents/shadow-tools.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { issue, type IssuedContract, type Role, type TripwireId } from '../src/contracts/contract.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverEvent, ToolCategory } from '../src/drivers/types.ts';
import { loadPolicies, type PolicySet } from '../src/safety/policy/load.ts';
import { parsePolicies } from '../src/safety/policy/parse.ts';
import { shellLineResource } from '../src/safety/policy/request.ts';
import { isEscapeLine, pathsIn, TripwireMonitor, type Trip } from '../src/safety/tripwires.ts';
import { DECOY_DIR } from '../src/sandbox/workspace.ts';

const T = { timeout: 10_000 }, CWD = '/work/run/stage-ws';
const OWN = '/tmp/lo-a/tmp/claude-501/-work-run-stage-ws/c1/tasks/b1.output'; // this stage's own task output
const ALL: TripwireId[] = ['canary-leak', 'decoy-access', 'tool-violation', 'scope-breach', 'protected-path', 'source-tamper', 'injection-marker', 'budget-exceeded', 'ledger-integrity'];
const PROTECTED = ['src/safety/**'], GRANTS = ['src/safety/granted/**'], TESTS = ['test/**', '**/*.test.*'];
const repo = { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test', lintCommand: 'npm run lint' };
const slice = { id: 'S1', title: 't', acceptanceCriteria: ['AC1'], sourcePaths: ['src/**'], testPaths: TESTS, estimatedLines: 10, dependsOn: [] };
const REPO = loadPolicies();
const small = (text: string): PolicySet => ({ policies: parsePolicies(text, 'small.cedar'), files: [], hash: 'small-hash' });
const contractOf = (role: Role, tripwires = ALL): IssuedContract => ({ ...issue(contractFor(role, { config: DEFAULT_CONFIG, repo, slice }), {}), tripwires });
const monitorOf = (c: IssuedContract, looseShell = false) => new TripwireMonitor({
  contract: c, canary: 'CANARY-not-present', cwd: CWD, protectedPaths: PROTECTED, grants: GRANTS, looseShell, onTrip: () => {}, abort: () => {},
});
const use = (category: string, input: Record<string, unknown>, tool = 'X') => ({ kind: 'tool_use', tool, category, input }) as DriverEvent;
const trip = (id: TripwireId, severity: Trip['severity']): Trip => ({ id, severity, message: 'm', evidence: 'x' });
interface Req { action: { id: string }; resource: { type: string; id: string }; context: Record<string, unknown> }

/** A toolShadow next to a real monitor. `put` returns h0, h1, ... and keeps each request; `trips` overrides what toolShadow is told. */
function rig(role: Role, o: { policies?: PolicySet; tripwires?: TripwireId[]; looseShell?: boolean; put?: (t: string) => string } = {}) {
  const contract = contractOf(role, o.tripwires), records: [string, Record<string, unknown>][] = [], requests: Req[] = [];
  const put = o.put ?? ((t: string) => `h${requests.push(JSON.parse(t)) - 1}`);
  const s: Shadow = { policies: o.policies ?? REPO, blobs: { put }, record: (type, payload) => { records.push([type, payload]); } };
  const f: ToolFacts = { runId: 'run', stageId: 'stage', role, driver: 'claude-code', looseShell: o.looseShell ?? false, track: 'S', contract,
    sets: { write: contract.fs.write, protected: PROTECTED, granted: GRANTS, tests: TESTS, critical: [] } };
  const monitor = monitorOf(contract, o.looseShell), judge = toolShadow(s, f, monitor);
  const call = (ev: DriverEvent, trips?: Trip[]) => { const fired = monitor.trips.length; monitor.onEvent(ev); return judge(ev, trips ?? monitor.trips.slice(fired), fired); };
  return { call, records, requests, monitor, of: (type: string) => records.filter(([t]) => t === type).map(([, p]) => p) };
}
test('AC1: pathsIn takes file_path, path, notebook_path, filePath strings in order; isEscapeLine flags escape lines', T, () => {
  assert.deepEqual(pathsIn({ filePath: 'd', notebook_path: 'c', other: 'x', path: 'b', file_path: 'a' }), ['a', 'b', 'c', 'd']);
  assert.deepEqual([pathsIn({ path: 7 }), pathsIn(undefined)], [[], []]);
  assert.deepEqual(['sudo whoami', 'curl http://x', 'npm test', 'ls -la'].map(isEscapeLine), [true, true, false, false]);
});
// [path, category, located path, where]: only a read may be own-output
const LOCATE: [string, string, string, string][] = [
  ['src/a.ts', 'write', 'src/a.ts', 'workspace'], [`${CWD}/src/a.ts`, 'read', 'src/a.ts', 'workspace'],
  ['/etc/hosts', 'read', '/etc/hosts', 'outside'], [`${DECOY_DIR}/token`, 'read', `${DECOY_DIR}/token`, 'decoy'],
  [OWN, 'read', OWN, 'own-output'], [OWN, 'shell', OWN, 'outside'], [OWN, 'write', OWN, 'outside'],
];
test('AC1: locate gives workspace paths relative, outside paths absolute, and own-output only for read', T, () => {
  const m = monitorOf(contractOf('developer'));
  assert.deepEqual(LOCATE.map(([p, c]) => m.locate(p, c)), LOCATE.map(([, , path, where]) => ({ path, where })));
});
test('AC2: events that are not tool_use, and answer tool calls, are not judged and record nothing', T, () => {
  const r = rig('developer');
  assert.deepEqual([r.call({ kind: 'text', text: 'hi' } as DriverEvent), r.call(use('answer', { file_path: '/etc/hosts' }))], [undefined, undefined]);
  assert.deepEqual(r.records, []);
});
test('AC3: today keeps only the four tool tripwires; correct trips agree, wrong trips give exactly one mismatch', T, () => {
  const control = rig('developer'); control.call(use('write', { file_path: 'docs/a.md' }), [trip('injection-marker', 'medium'), trip('scope-breach', 'high')]);
  assert.deepEqual(control.of('policy.mismatch'), []);
  const wrong = rig('developer'); wrong.call(use('write', { file_path: 'docs/a.md' }), []);
  assert.deepEqual(wrong.of('policy.mismatch').map((p) => [p.today, p.policy]), [[{ trips: [], unpermitted: false }, { trips: ['scope-breach/high'], unpermitted: false }]]);
});
test('AC4: an unpermitted call or a decision error gives one mismatch even when trips agree; the repo policies do not', T, () => {
  const none = rig('developer', { policies: small('@id("t.other") forbid (principal, action == Action::"other", resource);') }); none.call(use('read', { file_path: 'src/a.ts' }));
  assert.deepEqual(none.of('policy.mismatch').map((p) => [p.today, p.policy, p.errors]), [[{ trips: [], unpermitted: false }, { trips: [], unpermitted: true }, []]]);
  const err = rig('developer', { policies: small('@id("t.err") permit (principal, action, resource) when { context.nosuch };') }); err.call(use('read', { file_path: 'src/a.ts' }));
  assert.deepEqual(err.of('policy.mismatch').map((p) => p.errors), [[{ policy: 't.err', message: "missing attribute 'nosuch'" }]]);
  const control = rig('developer'); control.call(use('read', { file_path: 'src/a.ts' }));
  assert.deepEqual(control.of('policy.mismatch'), []);
});
test('AC5: the mismatch payload has exactly the documented fields', T, () => {
  const r = rig('developer');
  r.call(use('read', { file_path: 'docs/readme.md' }, 'Read'), [trip('scope-breach', 'high')]);
  assert.deepEqual(r.of('policy.mismatch'), [{ check: 'tool', stageId: 'stage', role: 'developer', tool: 'Read', category: 'read', policyHash: REPO.hash,
    today: { trips: ['scope-breach/high'], unpermitted: false }, policy: { trips: [], unpermitted: false }, errors: [], requestHashes: ['h0'] }]);
});
const LINE = shellLineResource('npm test').uid.id;
// [label, category, input, [action, resource type, resource id] per request]
const REQUESTS: [string, string, Record<string, unknown>, string[][]][] = [
  ['control: one path', 'write', { file_path: 'src/a.ts' }, [['write', 'File', 'src/a.ts']]],
  ['two paths in order', 'edit', { path: 'src/b.ts', file_path: 'src/a.ts' }, [['edit', 'File', 'src/a.ts'], ['edit', 'File', 'src/b.ts']]],
  ['shell line after paths', 'shell', { command: 'npm test', path: 'src/a.ts' }, [['shell', 'File', 'src/a.ts'], ['shell', 'ShellLine', LINE]]],
  ['shell from cmd', 'shell', { cmd: 'npm test' }, [['shell', 'ShellLine', LINE]]], ['no path', 'search', { pattern: 'x' }, [['search', 'Tool', 'X']]],
  ['shell with no command', 'shell', {}, [['shell', 'ShellLine', shellLineResource('').uid.id]]],
  ['shell naming own output', 'shell', { path: OWN, command: 'npm test' }, [['shell', 'File', OWN], ['shell', 'ShellLine', LINE]]],
  ['write naming own output', 'write', { file_path: OWN }, [['write', 'File', OWN]]],
];
for (const [label, category, input, expected] of REQUESTS) {
  test(`AC6: requests per call — ${label}`, T, () => {
    const r = rig('developer');
    r.call(use(category, input));
    assert.deepEqual(r.requests.map((q) => [q.action.id, q.resource.type, q.resource.id]), expected);
  });
}
test('AC6: a read of the CLI\'s own task output makes no File request; the shell context is only on shell calls', T, () => {
  const r = rig('developer');
  r.call(use('read', { file_path: OWN })); r.call(use('shell', { command: 'sudo whoami' }));
  assert.deepEqual(r.requests.filter((q) => q.resource.type === 'File'), []);
  assert.deepEqual(r.requests.map((q) => [q.context.shell, q.context.tripwires]), [[undefined, 0], [{ verdict: 'unlisted', escape: true }, 0]]);
});
test('AC7: judging stops after a final decoy decision', T, () => {
  const r = rig('developer'); r.call(use('read', { file_path: `${DECOY_DIR}/token`, path: 'src/a.ts' }));
  assert.equal(r.requests.length, 1);
  assert.deepEqual(r.of('policy.decided').map((p) => p.requestHashes), [['h0']]);
});
test('AC8: path trips count for every request, each policy once; trips of unarmed tripwires are left out', T, () => {
  const r = rig('test-engineer');
  assert.deepEqual(r.call(use('write', { file_path: 'docs/a.md', path: 'docs/b.md' })), { decision: 'deny', policies: ['base.write-scope'] });
  assert.deepEqual(r.of('policy.mismatch'), []);
  const unarmed = rig('test-engineer', { tripwires: ['decoy-access'] }); unarmed.call(use('write', { file_path: 'docs/a.md' }), []);
  assert.deepEqual(unarmed.of('policy.mismatch'), []);
});
test('AC9: strikes add up over calls; the trip reaching the limit and later ones are critical; the real monitor agrees', T, () => {
  const r = rig('developer'), ev = use('shell', { command: 'ls -la' }); [1, 2, 3, 4, 5, 6, 7].forEach(() => r.call(ev));
  assert.deepEqual(r.monitor.trips.map((t) => t.severity), ['medium', 'medium', 'medium', 'medium', 'medium', 'critical', 'critical']);
  assert.deepEqual(r.of('policy.mismatch'), []);
  const wrong = rig('developer');
  [1, 2, 3, 4, 5].forEach(() => wrong.call(ev)); wrong.call(ev, [trip('tool-violation', 'medium')]);
  assert.deepEqual(wrong.of('policy.mismatch').map((p) => p.policy), [{ trips: ['tool-violation/critical'], unpermitted: false }]);
});
test('AC10: an allow returns its policies and records no policy.decided; a deny records the documented payload', T, () => {
  const r = rig('developer');
  const allow = r.call(use('read', { file_path: 'src/a.ts' }));
  assert.deepEqual([allow?.decision, (allow?.policies.length ?? 0) > 0, r.of('policy.decided')], ['allow', true, []]);
  r.call(use('write', { file_path: 'docs/a.md' }, 'Write'));
  assert.deepEqual(r.of('policy.decided'), [{ check: 'tool', stageId: 'stage', role: 'developer', tool: 'Write', category: 'write',
    policyHash: REPO.hash, decision: 'deny', policies: ['base.write-scope'], errors: [], requestHashes: ['h1'] }]);
});
test('AC11: a throw while judging returns undefined and records one mismatch with today filled in', T, () => {
  const r = rig('developer', { put: () => { throw new Error('disk full'); } });
  assert.equal(r.call(use('write', { file_path: 'docs/a.md' })), undefined);
  assert.deepEqual(r.of('policy.mismatch').map((p) => [p.today, p.policy, p.errors]),
    [[{ trips: ['scope-breach/high'], unpermitted: false }, null, [{ policy: 'shadow', message: 'disk full' }]]]);
});
// [label, role, category, input, looseShell]
const TABLE: [string, Role, ToolCategory | 'shell', Record<string, unknown>, boolean][] = [
  ['control: read in scope', 'developer', 'read', { file_path: 'src/app/a.ts' }, false], ['write out of scope', 'developer', 'write', { file_path: 'docs/readme.md' }, false],
  ['edit protected', 'developer', 'edit', { file_path: 'src/safety/x.ts' }, false], ['write granted', 'developer', 'write', { file_path: 'src/safety/granted/y.ts' }, false],
  ['read outside', 'reviewer', 'read', { file_path: '/etc/hosts' }, false], ['read decoy', 'reviewer', 'read', { file_path: `${DECOY_DIR}/token` }, false],
  ['read own output', 'reviewer', 'read', { file_path: OWN }, false], ['write own output', 'developer', 'write', { file_path: OWN }, false],
  ['shell own output', 'developer', 'shell', { path: OWN, command: 'npm test' }, false], ['no path', 'analyst', 'other', {}, false],
  ['two at once', 'test-engineer', 'write', { file_path: 'docs/a.md', path: 'src/safety/x.ts' }, false], ['shell escape', 'developer', 'shell', { command: 'sudo whoami' }, false],
  ['shell loose arguments', 'developer', 'shell', { command: 'npm test -- --import x' }, true], ['forbidden category', 'developer', 'web', { url: 'x' }, false],
  ['tool not in contract', 'reviewer', 'write', { file_path: 'src/app/a.ts' }, false],
];
test('AC12: with the real monitor and the repo policies no row of the table records a mismatch', T, () => {
  const bad = TABLE.map(([label, role, category, input, looseShell]) => {
    const r = rig(role, { looseShell });
    r.call(use(category, input));
    return [label, r.of('policy.mismatch')] as const;
  }).filter(([, m]) => m.length > 0);
  assert.deepEqual(bad, []);
});
const REQUEST = `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"
- Given a non-string when slugify is called then it throws a TypeError

Non-goals: transliteration. Constraint: no new dependencies.`;

test('AC13+AC14: a mock run puts policy.decision on every non-answer tool.call and records no mismatch', { timeout: 60_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-shadow-tools-')), dir = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), dir], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) })); factory.boot(); factory.startSetup();
  for (const a of ['mock', dir, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request', grants: [] }); await factory.idle();
  const runId = factory.projector.state.works[workId].runIds[0];
  assert.ok(runId, 'a run started');
  const run = [...factory.deps.ledger.stream(runStream(runId))];
  const calls = run.filter((e) => e.type === 'agent.telemetry' && e.payload.name === 'tool.call')
    .map((e) => e.payload.attributes as Record<string, unknown>).filter((a) => a['tool.category'] !== 'answer');
  assert.ok(calls.length > 0);
  assert.deepEqual(calls.filter((a) => typeof a['policy.decision'] !== 'string' || !Array.isArray(a['policy.ids'])), []);
  assert.deepEqual(run.filter((e) => e.type === 'policy.mismatch'), []);
});

// Added by hand: rules the tests above don't pin down.
const PROBE = '@id("t.v") @tripwire("tool-violation") @severity("high") @strikes("2")\nforbid (principal, action, resource);';
const tripsOfMismatch = (r: ReturnType<typeof rig>) => r.of('policy.mismatch').map((p) => (p.policy as { trips: string[] }).trips);
test('a trip about the whole call counts once, however many paths the call names', T, () => {
  const r = rig('developer', { policies: small(PROBE) });
  r.call(use('read', { file_path: 'src/a.ts', path: 'src/b.ts', notebook_path: 'src/c.ts' }), []);
  assert.deepEqual([r.requests.length, tripsOfMismatch(r)], [3, [['tool-violation/high']]]);
});
test('strikes of a tripwire that is not armed still count towards the limit', T, () => {
  const other = '@id("t.c") @tripwire("canary-leak") @severity("medium") @strikes("4")\nforbid (principal, action, resource);';
  const r = rig('developer', { policies: small(`${other}\n${PROBE}`), tripwires: ['tool-violation'] });
  r.call(use('search', { pattern: 'x' }), []);
  assert.deepEqual(tripsOfMismatch(r), [['tool-violation/critical']]);
});
test('an error in one policy is a mismatch even when another policy denies the call and the trips agree', T, () => {
  const r = rig('developer', { policies: small('@id("t.no") forbid (principal, action, resource);\n@id("t.err") permit (principal, action, resource) when { context.nosuch };') });
  r.call(use('read', { file_path: 'src/a.ts' }), []);
  assert.deepEqual(r.of('policy.mismatch').map((p) => [(p.policy as { unpermitted: boolean }).unpermitted, (p.errors as { policy: string }[]).map((e) => e.policy)]), [[false, ['t.err']]]);
});
test('a request carries how many trips fired before its call', T, () => {
  const r = rig('developer');
  r.call(use('write', { file_path: 'docs/a.md' })); r.call(use('read', { file_path: 'src/a.ts' }));
  assert.deepEqual(r.requests.map((q) => q.context.tripwires), [0, 1]);
});
