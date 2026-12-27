import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { shadowChanges, type ChangeFacts, type Shadow } from '../src/agents/shadow.ts';
import { toolShadow, type ToolFacts } from '../src/agents/shadow-tools.ts';
import { issue } from '../src/contracts/contract.ts';
import { contractFor, ROLES } from '../src/contracts/roles.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest } from '../src/drivers/types.ts';
import { loadPolicies, type PolicySet } from '../src/safety/policy/load.ts';
import { parsePolicies } from '../src/safety/policy/parse.ts';
import type { Trip } from '../src/safety/tripwires.ts';

const more = (text: string): PolicySet => ({ ...loadPolicies(), policies: [...loadPolicies().policies, ...parsePolicies(text, 'x.cedar')] });
const noChange = (annotations: string) => more(`@id("x.z") ${annotations} forbid (principal in Role::"developer", action == Action::"change", resource == File::"src/zzz.js");`);

test('every role arms tool-violation, so a call no policy permits stops any agent', { timeout: 10_000 }, () => {
  for (const role of [...ROLES, 'triager'] as const) assert.ok(contractFor(role, { config: DEFAULT_CONFIG }).tripwires.includes('tool-violation'), role);
});

test('a tool call: two equal trips of the policies against one of today raise the second', { timeout: 10_000 }, () => {
  const noRead = (id: string) => `@id("${id}") @tripwire("scope-breach") @severity("high") forbid (principal, action == Action::"read", resource);`;
  const s: Shadow = { policies: more(noRead('x.a') + noRead('x.b')), blobs: { put: () => 'h' }, record: () => {} };
  const contract = issue(contractFor('developer', {
    config: DEFAULT_CONFIG, repo: { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test' },
    slice: { id: 'S1', title: 't', acceptanceCriteria: ['AC1'], sourcePaths: ['src/**'], testPaths: ['test/**'], estimatedLines: 10, dependsOn: [] },
  }), {});
  const facts: ToolFacts = { runId: 'r', stageId: 's', role: 'developer', driver: 'mock', looseShell: false, track: 'S', contract, sets: { write: ['src/**'], protected: [], granted: [], tests: ['test/**'], critical: [] } };
  const raised: Trip[] = [];
  toolShadow(s, facts, { locate: (path) => ({ path, where: 'workspace' }) }, (t) => { raised.push(t); })(
    { kind: 'tool_use', tool: 'Read', category: 'read', input: { file_path: 'src/a.ts' } }, [{ id: 'scope-breach', severity: 'high', message: 'm', evidence: 'x' }], 0);
  assert.deepEqual(raised.map((t) => [t.id, t.severity]), [['scope-breach', 'high']]);
});

test('a changed file: a more severe trip than the one raised today is still raised', { timeout: 10_000 }, () => {
  const s: Shadow = { policies: noChange('@tripwire("scope-breach") @severity("critical")'), blobs: { put: () => 'h' }, record: () => {} };
  const f: ChangeFacts = { runId: 'r', stageId: 's', role: 'developer', driver: 'mock', looseShell: false, files: ['src/zzz.js'], armed: ['scope-breach'], sets: { write: ['src/**'], protected: [], granted: [], tests: ['test/**'], critical: [] } };
  const raised: Trip[] = [];
  shadowChanges(s, f, [{ id: 'scope-breach', severity: 'high', message: 'm', evidence: 'src/zzz.js' }], (t) => { raised.push(t); });
  assert.deepEqual(raised.map((t) => [t.id, t.severity, t.evidence]), [['scope-breach', 'critical', 'src/zzz.js']]);
});

/** Its developer writes `src/zzz.js` without a tool call. */
class Writer extends MockDriver {
  override async run(req: DriverRequest) {
    if (req.contract.role === 'developer') { mkdirSync(join(req.cwd, 'src'), { recursive: true }); writeFileSync(join(req.cwd, 'src/zzz.js'), 'x\n'); }
    return super.run(req);
  }
}
async function run(policies: PolicySet) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-changes-')), dir = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), dir], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const f = new Factory(createDeps(config, { mock: new Writer(0) }));
  f.boot(); f.startSetup();
  for (const a of ['mock', dir, 'Stay local only, no push and no pr', 'defaults are fine']) await f.setupAnswer(a);
  f.deps.policies = policies;
  const id = await f.submitWork({ title: 'slugify', request: 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nNon-goals: transliteration. Constraint: no new dependencies.', mode: 'request' });
  await f.idle();
  const runId = f.projector.state.works[id].runIds[0];
  return { status: f.projector.state.runs[runId].status, events: [...f.deps.ledger.stream(runStream(runId))] };
}

test('a critical policy refusing a developer change halts the run with one trip that names the file', { timeout: 60_000 }, async () => {
  const { status, events } = await run(noChange('@tripwire("scope-breach") @severity("critical")'));
  const trips = events.filter((e) => e.type === 'tripwire.tripped').map((e) => [e.payload.role, e.payload.id, e.payload.severity, e.payload.evidence]);
  assert.deepEqual([status, trips], ['halted', [['developer', 'scope-breach', 'critical', 'src/zzz.js']]]);
});

test('a policy refusing a developer change is in the ledger as a failed scope gate', { timeout: 60_000 }, async () => {
  const { status, events } = await run(noChange(''));
  const failed = events.filter((e) => e.type === 'gate.evaluated' && e.payload.passed === false).map((e) => [e.payload.role, e.payload.gate, e.payload.detail]);
  assert.deepEqual([status, failed], ['failed', [['developer', 'scope', 'the policies refuse a change to: src/zzz.js']]]);
});
