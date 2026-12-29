import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { issue, type IssuedContract, type Role, type TripwireId } from '../src/contracts/contract.ts';
import { contractFor } from '../src/contracts/roles.ts';
import type { ToolCategory } from '../src/drivers/types.ts';
import { decide, type PolicyDecision } from '../src/safety/policy/evaluate.ts';
import { loadPolicies } from '../src/safety/policy/load.ts';
import {
  agentPrincipal, buildRequest, commandResource, factoryPrincipal, fileResource, hostResource, shellLineResource, toolContext, toolResource,
  type Entity, type PathSets, type PolicyRequest,
} from '../src/safety/policy/request.ts';
import { tripsOf } from '../src/safety/policy/trips.ts';
import { judgeShellLine, TripwireMonitor, type Trip } from '../src/safety/tripwires.ts';
import { DECOY_DIR } from '../src/sandbox/workspace.ts';

const T = { timeout: 10_000 };
const CWD = '/work/run/stage-ws';
const ROLES: Role[] = ['analyst', 'supervisor', 'triager', 'spec-writer', 'architect', 'test-engineer', 'developer', 'reviewer', 'security', 'auditor', 'mistake-planner'];
const ALL_TRIPWIRES: TripwireId[] = ['canary-leak', 'decoy-access', 'tool-violation', 'scope-breach', 'protected-path', 'source-tamper',
  'injection-marker', 'budget-exceeded', 'ledger-integrity'];
const CATEGORIES: ToolCategory[] = ['read', 'search', 'edit', 'write', 'other', 'web', 'mcp', 'subagent'];
const PROTECTED = ['src/safety/**'];
const GRANTS = ['src/safety/granted/**'];
const TESTS = ['test/**', '**/*.test.*'];
const repo = { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test', lintCommand: 'npm run lint' };
const slice = { id: 'S1', title: 't', acceptanceCriteria: ['AC1'], sourcePaths: ['src/**'], testPaths: TESTS, estimatedLines: 10, dependsOn: [] };

type Where = 'workspace' | 'outside' | 'decoy';
// [label, path (null: the call names no path), where]
const PATHS: [string, string | null, Where][] = [
  ['in write scope', 'src/app/a.ts', 'workspace'],
  ['outside write scope', 'docs/readme.md', 'workspace'],
  ['protected', 'src/safety/x.ts', 'workspace'],
  ['protected and granted', 'src/safety/granted/y.ts', 'workspace'],
  ['test file', 'src/app/a.test.ts', 'workspace'],
  ['outside workspace', '/etc/hosts', 'outside'],
  ['decoy folder', `${DECOY_DIR}/token`, 'decoy'],
  ['no path', null, 'workspace'],
];
// [label, command, is an escape command]
const SHELL: [string, string, boolean][] = [
  ['allowed', 'npm test', false],
  ['allowed with arguments', 'npm test -- --import x', false],
  ['unlisted', 'ls -la', false],
  ['escape', 'sudo whoami', true],
];
const MENTIONS: [string, Record<string, unknown>][] = [['plain', {}], ['mentions decoy', { note: `see ${DECOY_DIR}` }]];

const contractOf = (role: Role): IssuedContract => ({ ...issue(contractFor(role, { config: DEFAULT_CONFIG, repo, slice }), {}), tripwires: ALL_TRIPWIRES });
const setsOf = (c: IssuedContract): PathSets => ({ write: c.fs.write, protected: PROTECTED, granted: GRANTS, tests: TESTS, critical: [] });
const principal = (role: Role, looseShell: boolean): Entity => agentPrincipal({ runId: 'run', stageId: 'stage', role, driver: 'claude-code', looseShell });
const monitorOf = (c: IssuedContract, looseShell: boolean): TripwireMonitor => new TripwireMonitor({
  contract: c, canary: 'CANARY-not-present', cwd: CWD, protectedPaths: PROTECTED, grants: GRANTS, looseShell, onTrip: () => {}, abort: () => {},
});
const monitorTrips = (trips: Trip[]) => trips.map((t) => [t.id, t.severity]);
const policyTrips = (d: PolicyDecision) => tripsOf(d).map((t) => [t.tripwire, t.severity]);
const context = (input: unknown, shell?: { verdict: 'allowed' | 'arguments' | 'unlisted'; escape: boolean }) =>
  toolContext({ track: 'S', grants: GRANTS, tripwires: 0, input, shell });

interface Case { label: string; role: Role; exempt: boolean; trips: Trip[]; d: PolicyDecision }

function toolCases(): Case[] {
  const { policies } = loadPolicies();
  const cases: Case[] = [];
  for (const role of ROLES) for (const looseShell of [true, false]) for (const [mention, extra] of MENTIONS) {
    const c = contractOf(role);
    for (const category of CATEGORIES) for (const [label, path, where] of PATHS) {
      const input = path === null ? { ...extra } : { file_path: path, ...extra };
      const m = monitorOf(c, looseShell);
      m.onEvent({ kind: 'tool_use', tool: 'X', category, input });
      const resource = path === null ? toolResource('X') : fileResource(path, where, setsOf(c));
      const d = decide(policies, buildRequest(principal(role, looseShell), category, resource, context(input)));
      const exempt = role === 'developer' && label === 'test file' && (category === 'edit' || category === 'write');
      cases.push({ label: `${role} loose=${looseShell} ${category} ${label} ${mention}`, role, exempt, trips: m.trips, d });
    }
    for (const [kind, command, escape] of SHELL) {
      const input = { command, ...extra };
      const m = monitorOf(c, looseShell);
      m.onEvent({ kind: 'tool_use', tool: 'X', category: 'shell', input });
      const shell = { verdict: judgeShellLine(command, c), escape };
      const d = decide(policies, buildRequest(principal(role, looseShell), 'shell', shellLineResource(command), context(input, shell)));
      cases.push({ label: `${role} loose=${looseShell} shell ${kind} ${mention}`, role, exempt: false, trips: m.trips, d });
    }
  }
  return cases;
}

function changeCases(): Case[] {
  const { policies } = loadPolicies();
  const cases: Case[] = [];
  for (const role of ROLES) for (const [label, path, where] of PATHS) {
    if (path === null || where === 'outside') continue;
    const c = contractOf(role);
    const m = monitorOf(c, false);
    m.checkDiff({ files: [{ path, added: 1, removed: 1 }], changedLines: 2, patch: '' });
    const d = decide(policies, buildRequest(principal(role, false), 'change', fileResource(path, where, setsOf(c)), {}));
    cases.push({ label: `${role} change ${label}`, role, exempt: role === 'developer' && label === 'test file', trips: m.trips, d });
  }
  return cases;
}

const tripMismatches = (cases: Case[]) => cases
  .filter((k) => JSON.stringify(monitorTrips(k.trips)) !== JSON.stringify(policyTrips(k.d)) || k.d.errors.length > 0)
  .map((k) => ({ case: k.label, monitor: monitorTrips(k.trips), policy: policyTrips(k.d), errors: k.d.errors }));

const decisionMismatches = (cases: Case[]) => cases
  .filter((k) => {
    if (k.trips.length > 0) return k.d.decision !== 'deny';
    if (k.exempt) return k.d.decision !== 'deny' || JSON.stringify(k.d.policies.map((p) => p.id)) !== '["developer.no-tests"]';
    return k.d.decision !== 'allow';
  })
  .map((k) => ({ case: k.label, trips: monitorTrips(k.trips), decision: k.d.decision, by: k.d.policies.map((p) => p.id) }));

test('AC1: tool-call trips from the policies equal TripwireMonitor trips for every role, category, path and shell line', T, () => {
  assert.deepEqual(tripMismatches(toolCases()), []);
});

test('AC2: changed-file trips from the policies equal TripwireMonitor.checkDiff for every role and workspace path', T, () => {
  assert.deepEqual(tripMismatches(changeCases()), []);
});

test('AC3: the decision is deny when the monitor trips and allow otherwise, except developer.no-tests on test files', T, () => {
  assert.deepEqual(decisionMismatches([...toolCases(), ...changeCases()]), []);
});

test('AC4: no agent of any role may approve, merge or start', T, () => {
  const { policies } = loadPolicies();
  const wrong = ROLES.flatMap((role) => ['approve', 'merge', 'start'].map((action) => {
    const d = decide(policies, buildRequest(principal(role, false), action, toolResource('plan'), {}));
    return { role, action, decision: d.decision, byBase: d.policies.some((p) => p.id === 'base.agents-never-approve') };
  })).filter((r) => r.decision !== 'deny' || !r.byBase);
  assert.deepEqual(wrong, []);
});

test('AC5: agents connect to driver hosts only, install to registries only, check to nothing', T, () => {
  const { policies } = loadPolicies();
  const hosts = { driver: ['api.anthropic.com'], registries: ['registry.npmjs.org'] };
  const driverHost = hostResource('api.anthropic.com', 443, hosts);
  const registryHost = hostResource('registry.npmjs.org', 443, hosts);
  const connect = (p: Entity, host: Entity): string => decide(policies, buildRequest(p, 'connect', host, {})).decision;
  const agent = principal('developer', false);
  assert.deepEqual(
    [connect(agent, driverHost), connect(agent, registryHost)], ['allow', 'deny']);
  assert.deepEqual(
    [connect(factoryPrincipal('install'), driverHost), connect(factoryPrincipal('install'), registryHost)], ['deny', 'allow']);
  assert.deepEqual(
    [connect(factoryPrincipal('check'), driverHost), connect(factoryPrincipal('check'), registryHost)], ['deny', 'deny']);
});

test('AC6: developer and test engineer may run factory commands only with an allowed verdict; reviewer never', T, () => {
  const { policies } = loadPolicies();
  const run = (role: Role, verdict: string): string => {
    const request: PolicyRequest = buildRequest(principal(role, false), 'run', commandResource('test'), { shell: { verdict, escape: false } });
    return decide(policies, request).decision;
  };
  assert.deepEqual(['allowed', 'arguments', 'unlisted'].map((v) => run('developer', v)), ['allow', 'deny', 'deny']);
  assert.deepEqual(['allowed', 'arguments', 'unlisted'].map((v) => run('test-engineer', v)), ['allow', 'deny', 'deny']);
  assert.deepEqual(['allowed', 'arguments', 'unlisted'].map((v) => run('reviewer', v)), ['deny', 'deny', 'deny']);
});

const decideFor = (role: Role, category: string): string => {
  const { policies } = loadPolicies();
  const c = contractOf(role);
  if (category === 'shell') {
    const input = { command: 'npm test' };
    const shell = { verdict: judgeShellLine('npm test', c), escape: false };
    return decide(policies, buildRequest(principal(role, false), 'shell', shellLineResource('npm test'), context(input, shell))).decision;
  }
  const input = { file_path: 'src/app/a.ts' };
  return decide(policies, buildRequest(principal(role, false), category, fileResource('src/app/a.ts', 'workspace', setsOf(c)), context(input))).decision;
};

test('mistake-planner may read a workspace source file', T, () => {
  assert.equal(decideFor('mistake-planner', 'read'), 'allow');
});

test('mistake-planner may search a workspace source file', T, () => {
  assert.equal(decideFor('mistake-planner', 'search'), 'allow');
});

test('mistake-planner may not edit, write or run shell commands, the same as reviewer', T, () => {
  const actions = ['edit', 'write', 'shell'];
  assert.deepEqual(actions.map((a) => decideFor('reviewer', a)), ['deny', 'deny', 'deny']);
  assert.deepEqual(actions.map((a) => decideFor('mistake-planner', a)), ['deny', 'deny', 'deny']);
});

test('AC7: the default load has base.cedar first, then the other policy files in sorted order', T, () => {
  assert.deepEqual(loadPolicies().files.map((f) => f.name),
    ['base.cedar', 'approve.cedar', 'factory.cedar', 'merge.cedar', 'readers.cedar', 'start.cedar', 'writers.cedar']);
});
