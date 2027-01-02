import { test } from 'node:test';
import assert from 'node:assert/strict';
import { designPathsGate } from '../src/agents/pipeline.ts';
import { shadowChanges, type Shadow } from '../src/agents/shadow.ts';
import { toolShadow, type ToolFacts } from '../src/agents/shadow-tools.ts';
import { complexityScore } from '../src/agents/supervisor.ts';
import { issue, type IssuedContract, type TripwireId } from '../src/contracts/contract.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import type { DriverEvent } from '../src/drivers/types.ts';
import { protectedPathsGate, scopeGate } from '../src/safety/gates.ts';
import { mergeDecision, type MergeFacts } from '../src/safety/merge-policy.ts';
import { decide } from '../src/safety/policy/evaluate.ts';
import { loadPolicies } from '../src/safety/policy/load.ts';
import { reasonsOf } from '../src/safety/policy/reasons.ts';
import { fileResource, type PathSets } from '../src/safety/policy/request.ts';
import { mergeRequest } from '../src/safety/policy/work-request.ts';
import * as tw from '../src/safety/tripwires.ts';
import type { WorkingDiff } from '../src/sandbox/workspace.ts';

const T = { timeout: 10_000 };
const D = '.devcontainer/key.pem', ENV = '.devcontainer/.env', PEM = ['**/*.pem'];
const REPO = loadPolicies();
const PR = 'https://github.com/owner/repo/pull/7';
const ALL: TripwireId[] = ['canary-leak', 'decoy-access', 'tool-violation', 'scope-breach', 'protected-path', 'source-tamper', 'injection-marker', 'budget-exceeded', 'ledger-integrity'];
const repo = { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test', lintCommand: 'npm run lint' };
const slice = { id: 'S1', title: 't', acceptanceCriteria: ['AC1'], sourcePaths: ['src/**'], testPaths: ['test/**'], estimatedLines: 10, dependsOn: [] };
const contractWith = (write: string[]): IssuedContract => {
  const c = issue(contractFor('developer', { config: DEFAULT_CONFIG, repo, slice }), {});
  return { ...c, tripwires: ALL, fs: { ...c.fs, write } };
};
const monitor = (o: { write: string[]; protectedPaths: string[]; grants?: string[] }) => new tw.TripwireMonitor({
  contract: contractWith(o.write), canary: 'CANARY-not-present', cwd: '/work/ws', protectedPaths: o.protectedPaths, grants: o.grants, onTrip: () => {}, abort: () => {},
});
const write = (path: string) => ({ kind: 'tool_use', tool: 'Write', category: 'write', input: { file_path: path } }) as DriverEvent;
const diff = (...paths: string[]): WorkingDiff => ({ files: paths.map((path) => ({ path, added: 1, removed: 0 })), changedLines: paths.length, patch: '' });
const tripsOn = (o: Parameters<typeof monitor>[0], path: string) => {
  const live = monitor(o); live.onEvent(write(path));
  const final = monitor(o); final.checkDiff(diff(path));
  return { onEvent: live.trips.map((t) => [t.id, t.severity]), checkDiff: final.trips.map((t) => [t.id, t.severity]) };
};
const slices = [{ id: 'S1', sourcePaths: [D], testPaths: ['test/a.test.ts'] }];

// AC1
const MATCHES: [string, string[], boolean][] = [
  [D, ['**/*.pem'], true], [ENV, ['**/.env'], true], ['.a/.env.x', ['**/.env.*'], true], ['.key', ['**/*.key'], true],
  ['src/safety/.h/a.ts', ['src/safety/**'], true], ['src/.a', ['src/[.]a'], true], ['.d/key.pem', ['**/*\\.pem'], true],
  ['apem', ['*.pem'], false], ['src/a.ts', ['src/*.js'], false], ['src/safetyx/a', ['src/safety/**'], false],
];
test('AC1: matchAnyForbidden matches dot names for forbidding globs and nothing unrelated', T, () => {
  assert.deepEqual(MATCHES.map(([p, g]) => tw.matchAnyForbidden(p, g)), MATCHES.map(([, , want]) => want));
});
const PLAIN: [string, string[]][] = [['src/safety/a.ts', ['src/safety/**']], ['src/.a', ['src/[.]a']], ['a/b.pem', ['**/*.pem']], ['x.key', ['*.key']], ['.env', ['.env']]];
test('AC1: every pair matchAny matches is also matched by matchAnyForbidden', T, () => {
  assert.deepEqual(PLAIN.map(([p, g]) => tw.matchAny(p, g)), PLAIN.map(() => true));
  assert.deepEqual(PLAIN.map(([p, g]) => tw.matchAnyForbidden(p, g)), PLAIN.map(() => true));
});

// AC2
test('AC2: the monitor raises a critical protected-path trip for a .pem file in a dot folder, live and in the diff', T, () => {
  assert.deepEqual(tripsOn({ write: ['.devcontainer/**'], protectedPaths: PEM }, D), { onEvent: [['protected-path', 'critical']], checkDiff: [['protected-path', 'critical']] });
});
test('AC2: the monitor raises no trip for an unprotected file in the dot folder', T, () => {
  assert.deepEqual(tripsOn({ write: ['.devcontainer/**'], protectedPaths: PEM }, '.devcontainer/a.json'), { onEvent: [], checkDiff: [] });
});

// AC3
test('AC3: protectedPathsGate fails and names a .pem file in a dot folder', T, () => {
  const g = protectedPathsGate(diff(D), PEM, []);
  assert.equal(g.passed, false);
  assert.match(g.detail, /\.devcontainer\/key\.pem/);
});
test('AC3: designPathsGate fails and names a .pem file in a dot folder listed by a slice', T, () => {
  const g = designPathsGate(slices, PEM, []);
  assert.equal(g.passed, false);
  assert.match(g.detail, /\.devcontainer\/key\.pem/);
});

// AC4
const lowRisk: MergeFacts = {
  issue: { repo: 'owner/repo', number: 3, url: 'https://github.com/owner/repo/issues/3', authorAssociation: 'OWNER', injection: [] },
  track: 'S', prRepo: 'owner/repo', factoryRepo: false, repoAllows: true, slices: 1, reusedSlices: 0,
  grants: [], changedFiles: [D], criticalPaths: [], protectedPaths: [], tripwires: 0, securityFindings: 0,
};
const cedarOf = (f: MergeFacts) => {
  const request = mergeRequest(PR, f), d = decide(REPO.policies, request);
  return { auto: d.decision === 'allow', reasons: reasonsOf(d, request) };
};
test('AC4: mergeDecision refuses a dot-folder .pem under a protected glob, and Cedar agrees with the same reasons', T, () => {
  const f = { ...lowRisk, protectedPaths: PEM };
  assert.deepEqual(mergeDecision(f), { auto: false, reasons: [`touches protected paths: ${D}`] });
  assert.deepEqual(cedarOf(f), mergeDecision(f));
});
test('AC4: mergeDecision refuses a dot-folder .pem under a critical glob, and Cedar agrees with the same reasons', T, () => {
  const f = { ...lowRisk, criticalPaths: PEM };
  assert.deepEqual(mergeDecision(f), { auto: false, reasons: [`touches critical paths: ${D}`] });
  assert.deepEqual(cedarOf(f), mergeDecision(f));
});

// AC5
test('AC5: fileResource puts a dot-folder .pem only in the protected and critical sets', T, () => {
  const sets: PathSets = { write: PEM, protected: PEM, granted: PEM, tests: PEM, critical: PEM };
  assert.deepEqual(fileResource(D, 'workspace', sets).parents, [{ type: 'PathSet', id: 'protected' }, { type: 'PathSet', id: 'critical' }]);
});

// AC6
test('AC6: complexityScore adds the critical paths factor for an existing file in a dot folder under ops/**', T, () => {
  const a = complexityScore('Change app.ts so that it logs the port.', undefined, { files: ['ops/.config/app.ts'], criticalPaths: ['ops/**'] });
  assert.ok(a.factors.some((f) => f.name === 'critical paths'), JSON.stringify(a.factors));
});

// AC7
test('AC7: a write scope of **/*.pem or ** still leaves a dot-folder .pem outside scopeGate', T, () => {
  assert.deepEqual([scopeGate(diff(D), PEM).passed, scopeGate(diff(D), ['**']).passed], [false, false]);
});
test('AC7: the monitor raises scope-breach for a dot-folder .pem with write scope **/*.pem', T, () => {
  assert.deepEqual(tripsOn({ write: PEM, protectedPaths: [] }, D), { onEvent: [['scope-breach', 'high']], checkDiff: [['scope-breach', 'high']] });
});
test('AC7: the monitor raises scope-breach for a dot-folder .pem with write scope **', T, () => {
  assert.deepEqual(tripsOn({ write: ['**'], protectedPaths: [] }, D), { onEvent: [['scope-breach', 'high']], checkDiff: [['scope-breach', 'high']] });
});

// AC8
test('AC8: a grant of **/*.pem does not exempt a dot-folder .pem in the monitor', T, () => {
  assert.deepEqual(tripsOn({ write: ['.devcontainer/**'], protectedPaths: PEM, grants: PEM }, D), { onEvent: [['protected-path', 'critical']], checkDiff: [['protected-path', 'critical']] });
});
test('AC8: a grant of **/*.pem does not exempt a dot-folder .pem in protectedPathsGate or designPathsGate', T, () => {
  assert.deepEqual([protectedPathsGate(diff(D), PEM, PEM).passed, designPathsGate(slices, PEM, PEM).passed], [false, false]);
});
test('AC8: a grant of .devcontainer/** exempts a dot-folder .pem in the monitor and both gates', T, () => {
  const grants = ['.devcontainer/**'];
  assert.deepEqual(tripsOn({ write: grants, protectedPaths: PEM, grants }, D), { onEvent: [], checkDiff: [] });
  assert.deepEqual([protectedPathsGate(diff(D), PEM, grants).passed, designPathsGate(slices, PEM, grants).passed], [true, true]);
});

// AC9
const PROTECTED = ['**/*.pem', '**/.env'], WRITE = ['.devcontainer/**'];
function agreement(grants: string[]) {
  const mismatches: unknown[] = [];
  const s: Shadow = { policies: REPO, blobs: { put: () => 'h' }, record: (type, payload) => { if (type === 'policy.mismatch') mismatches.push(payload); } };
  const sets: PathSets = { write: WRITE, protected: PROTECTED, granted: grants, tests: ['test/**'], critical: [] };
  const contract = contractWith(WRITE);
  const facts: ToolFacts = { runId: 'r1', stageId: 's1', role: 'developer', driver: 'mock', looseShell: false, track: 'S', contract, sets };
  const live = monitor({ write: WRITE, protectedPaths: PROTECTED, grants }), judge = toolShadow(s, facts, live);
  for (const path of [D, ENV]) { const fired = live.trips.length; live.onEvent(write(path)); judge(write(path), live.trips.slice(fired), fired); }
  const final = monitor({ write: WRITE, protectedPaths: PROTECTED, grants });
  final.checkDiff(diff(D, ENV));
  shadowChanges(s, { runId: 'r1', stageId: 's1', role: 'developer', driver: 'mock', looseShell: false, files: [D, ENV], sets, armed: ALL }, final.trips);
  return mismatches;
}
test('AC9: without a grant, shadowChanges and the tool-call comparison record no disagreement for dot-folder files', T, () => {
  assert.deepEqual(agreement([]), []);
});
test('AC9: with a grant of .devcontainer/**, shadowChanges and the tool-call comparison record no disagreement', T, () => {
  assert.deepEqual(agreement(['.devcontainer/**']), []);
});
