import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { runAgent } from '../src/agents/runtime.ts';
import { issue } from '../src/contracts/contract.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest } from '../src/drivers/types.ts';
import { loadPolicies } from '../src/safety/policy/load.ts';
import { parsePolicies } from '../src/safety/policy/parse.ts';
import { replayLedger } from '../scripts/replay.ts';

const T = { timeout: 10_000 };
const FACTS = { track: 'M', testGlobs: ['test/**'], criticalPaths: ['src/crit/**'], grants: ['src/core/ledger.ts'] };
const contract = issue(contractFor('developer', {
  config: DEFAULT_CONFIG, repo: { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test' },
  slice: { id: 'S1', title: 't', acceptanceCriteria: ['AC1'], sourcePaths: ['src/**'], testPaths: ['test/**'], estimatedLines: 10, dependsOn: [] },
}), {});

/** One recorded turn with one read of `path`, whose recorded decision is `recorded` (none: a ledger from before the policies). */
function replay(path: string, recorded: [string, string[]] | undefined, extraPolicy = '', facts: Partial<typeof FACTS> = FACTS) {
  const input = { file_path: path };
  const verdict = recorded ? { 'policy.decision': recorded[0], 'policy.ids': recorded[1] } : {};
  const payloads: [string, Record<string, unknown>][] = [
    ['contract.issued', { stageId: 'st1', role: 'developer', driver: 'copilot', contract }],
    ['tripwire.armed', { stageId: 'st1', role: 'developer', cwd: '/nonexistent-replay/ws', cwdReal: '/nonexistent-replay/ws', protectedPaths: ['src/core/ledger.ts'], grants: [], looseShell: false, ...facts }],
    ['agent.telemetry', { traceId: 't', spanId: 's', name: 'tool.call', attributes: { 'agent.role': 'developer', 'agent.driver': 'copilot', 'stage.id': 'st1', 'tool.name': 'Read', 'tool.category': 'read', 'tool.input': JSON.stringify(input), 'tool.input_hash': 'h1', ...verdict } }],
  ];
  const events = payloads.map(([type, payload], i) => ({ seq: i + 1, id: `ev${i}`, ts: '2026-12-27T00:00:00.000Z', stream: 'run:r1', type, actor: 'factory', payload, payloadHash: '', prevHash: '', hash: '' }));
  const repo = loadPolicies();
  return replayLedger(events as never, () => JSON.stringify(input), { ...repo, policies: [...repo.policies, ...parsePolicies(extraPolicy, 'x.cedar')] });
}
const forbid = (when: string) => `@id("x.z") forbid (principal, action == Action::"read", resource) when { ${when} };`;

test('every recorded fact reaches the policies: each of these refuses only with it', T, () => {
  const cases: [string, string][] = [
    ['src/a.ts', 'context.track == "M"'],
    ['src/a.ts', 'principal.driver.name == "copilot"'],
    ['src/a.ts', 'context.grants.contains("src/core/ledger.ts")'],
    ['src/core/ledger.ts', 'resource in PathSet::"granted"'],
    ['src/core/ledger.ts', 'resource in PathSet::"protected"'],
    ['src/crit/a.ts', 'resource in PathSet::"critical"'],
    ['test/a.test.ts', 'resource in PathSet::"tests"'],
  ];
  for (const [path, when] of cases) {
    const r = replay(path, ['deny', ['x.z']], forbid(when));
    assert.deepEqual([r.mismatches, r.policyDecisions], [[], 1], when);
  }
});

test('a ledger that lacks any one of the three new facts is counted, not judged', T, () => {
  for (const fact of ['track', 'testGlobs', 'criticalPaths'] as const) {
    const { [fact]: _, ...rest } = FACTS;
    const r = replay('src/a.ts', ['deny', ['x.gone']], '', rest);
    assert.deepEqual([r.mismatches, r.policyDecisions, r.notReplayable], [[], 0, { 'no-policy-facts': 1 }], fact);
  }
});

test('a call recorded without a decision is neither judged nor counted', T, () => {
  const r = replay('src/a.ts', undefined, forbid('true'));
  assert.deepEqual([r.mismatches, r.policyDecisions, r.notReplayable], [[], 0, {}]);
});

test('the same decision by another policy is a difference', T, () => {
  const r = replay('src/a.ts', ['allow', ['writers.gone']]);
  assert.deepEqual(r.mismatches.map((m) => [m.kind, m.recorded, m.replayed]), [['policy', { decision: 'allow', policies: ['writers.gone'] }, { decision: 'allow', policies: ['writers.read'] }]]);
});

/** Its agent reads one file of the critical paths. */
class Reader extends MockDriver {
  override async run(req: DriverRequest) {
    req.onEvent({ kind: 'tool_use', tool: 'Read', category: 'read', input: { file_path: 'src/crit/a.ts' } });
    return super.run(req);
  }
}

test("a turn records its repo's critical paths, is judged by them, and replays the same", T, async () => {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-critical-'));
  const deps = createDeps(structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory'), criticalPaths: { r: ['src/crit/**'], other: ['x/**'] } }), { mock: new Reader(0) });
  deps.config.drivers.default = 'mock';
  deps.policies = { ...deps.policies, policies: [...deps.policies.policies, ...parsePolicies(forbid('resource in PathSet::"critical"'), 'x.cedar')] };
  await runAgent(deps, {
    contract: contractFor('developer', { config: deps.config }), stream: 'run:r1', stageId: 'st1', trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) },
    task: 't', artifacts: {} as never, cwd: join(base, 'work'), issuedFor: {}, repo: { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test' },
  });
  const events = [...deps.ledger.stream('run:r1')];
  assert.deepEqual(events.filter((e) => e.type === 'tripwire.armed').map((e) => e.payload.criticalPaths), [['src/crit/**']]);
  const ids = events.filter((e) => e.type === 'agent.telemetry').map((e) => (e.payload.attributes as Record<string, unknown>)['policy.ids']);
  assert.ok(ids.some((i) => Array.isArray(i) && i.includes('x.z')), JSON.stringify(ids));
  const r = replayLedger(events, (h) => deps.blobs.get(h), deps.policies);
  assert.deepEqual([r.mismatches, r.policyDecisions > 0], [[], true]);
  deps.ledger.close();
});
