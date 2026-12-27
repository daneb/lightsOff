import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replayLedger, type ReplayEvent } from '../scripts/replay.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { shadowMerge } from '../src/agents/shadow.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { Ledger } from '../src/core/ledger.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest } from '../src/drivers/types.ts';
import { mergeDecision, type MergeFacts } from '../src/safety/merge-policy.ts';
import { loadPolicies, type PolicySet } from '../src/safety/policy/load.ts';
import { parsePolicies } from '../src/safety/policy/parse.ts';

const F = { timeout: 60_000 }, T = { timeout: 10_000 };
const REQUEST = 'Add a slugify(text) function to textkit.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"';
const XZ = '@id("x.z") @tripwire("scope-breach") @severity("critical") forbid (principal, action == Action::"read", resource == File::"src/zzz.js");';
const NO_MERGE = '@id("x.no-merge") @reason("never") forbid (principal, action == Action::"merge", resource);';
const withExtra = (text: string): PolicySet => ({ ...loadPolicies(), policies: [...loadPolicies().policies, ...parsePolicies(text, 'x.cedar')] });

class ReadsZzzDriver extends MockDriver {
  constructor() { super(0); }
  override async run(req: DriverRequest) {
    if (req.contract.role === 'developer') req.onEvent({ kind: 'tool_use', tool: 'Read', category: 'read', input: { file_path: 'src/zzz.js' } });
    return super.run(req);
  }
}

let ran: Promise<{ events: ReplayEvent[]; readBlob: (h: string) => string }> | undefined;
const mockRun = () => ran ??= (async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lightsoff-replay-pol-'))), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const f = new Factory(createDeps(config, { mock: new ReadsZzzDriver() }));
  f.boot(); f.startSetup();
  for (const a of ['mock', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await f.setupAnswer(a);
  f.deps.policies = withExtra(XZ);
  const workId = await f.submitWork({ title: 'slugify', request: REQUEST, mode: 'request', grants: [] });
  await f.idle();
  const runId = f.projector.state.works[workId].runIds[0]!;
  return { events: [...f.deps.ledger.stream(runStream(runId))], readBlob: (h: string) => f.deps.blobs.get(h) };
})();

const attrsOf = (e: ReplayEvent) => (e.payload.attributes ?? {}) as Record<string, unknown>;
const without = (o: Record<string, unknown>, ...keys: string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const judged =(events: ReplayEvent[]) => events.filter((e) => e.type === 'agent.telemetry' && e.payload.name === 'tool.call' && 'policy.decision' in attrsOf(e)).length;

test('AC1: with the same policies a policy-stopped run replays without mismatch', F, async () => {
  const { events, readBlob } = await mockRun();
  const r = replayLedger(events, readBlob, withExtra(XZ));
  assert.deepEqual(r.mismatches, []);
  assert.equal(r.matched, 1);
  assert.equal(r.policyDecisions, judged(events));
});

test('AC2: with the repository policies the changed policy decision and the lost trip are mismatches', F, async () => {
  const { events, readBlob } = await mockRun();
  const r = replayLedger(events, readBlob);
  assert.deepEqual(r.mismatches.map((m) => m.kind).sort(), ['policy', 'trip']);
  const p = r.mismatches.find((m) => m.kind === 'policy')!;
  assert.deepEqual([p.recorded, p.replayed], [{ decision: 'deny', policies: ['x.z'] }, { decision: 'allow', policies: ['writers.read'] }]);
});

test('AC3: without policy facts in tripwire.armed calls count as no-policy-facts and trips are still compared', F, async () => {
  const { events, readBlob } = await mockRun();
  const stripped = events.map((e) => e.type === 'tripwire.armed' ? { ...e, payload: without(e.payload, 'testGlobs') } : e);
  const r = replayLedger(stripped, readBlob, withExtra(XZ));
  assert.equal(r.policyDecisions, 0);
  assert.equal(r.notReplayable['no-policy-facts'], judged(events));
  assert.deepEqual(r.mismatches.map((m) => m.kind), ['trip']);
});

test('AC4: a tool call without policy.decision is not judged or counted, and its trips are compared', F, async () => {
  const { events, readBlob } = await mockRun();
  const isZzz = (e: ReplayEvent) => e.payload.name === 'tool.call' && String(attrsOf(e)['tool.input']).includes('src/zzz.js');
  const bare = events.map((e) => isZzz(e) ? { ...e, payload: { ...e.payload, attributes: without(attrsOf(e), 'policy.decision', 'policy.ids') } } : e);
  const r = replayLedger(bare, readBlob, withExtra(XZ));
  assert.equal(r.policyDecisions, judged(events) - 1);
  assert.equal(r.notReplayable['no-policy-facts'], undefined);
  assert.deepEqual(r.mismatches.map((m) => m.kind), ['trip']);
});

const FACTS: MergeFacts = {
  issue: { repo: 'o/r', number: 1, url: 'https://github.com/o/r/issues/1', authorAssociation: 'OWNER', injection: [] },
  track: 'S', prRepo: 'o/r', factoryRepo: false, repoAllows: true, slices: 1, reusedSlices: 0, grants: [], changedFiles: ['src/a.ts'],
  criticalPaths: [], protectedPaths: [], tripwires: 0, securityFindings: 0,
};
const quiet = (policies: PolicySet) => ({ policies, blobs: { put: () => 'h' }, record: () => {} });
const merge = (payload: Record<string, unknown>): ReplayEvent => ({ seq: 1, stream: 'run:r1', type: 'integration.merge-decision', payload: { prUrl: 'u', facts: FACTS, ...payload } });
const recorded = shadowMerge(quiet(loadPolicies()), 'u', FACTS, mergeDecision(FACTS));
const noBlob = (h: string): string => { throw new Error(`no blob ${h}`); };

test('AC5: a merge decision with policies replays without mismatch under the same policies', T, () => {
  assert.deepEqual(replayLedger([merge({ ...recorded })], noBlob, loadPolicies()).mismatches, []);
});

test('AC5: a merge decision with policies is one merge mismatch, with policies, under policies that change it', T, () => {
  const r = replayLedger([merge({ ...recorded })], noBlob, withExtra(NO_MERGE));
  assert.deepEqual(r.mismatches.map((m) => m.kind), ['merge']);
  assert.deepEqual((r.mismatches[0]!.recorded as { policies: unknown }).policies, recorded.policies);
  assert.ok(((r.mismatches[0]!.replayed as { policies: string[] }).policies).includes('x.no-merge'));
});

test('AC6: a merge decision without policies is replayed through mergeDecision alone', T, () => {
  const d = mergeDecision(FACTS);
  assert.deepEqual(replayLedger([merge({ auto: d.auto, reasons: d.reasons })], noBlob, withExtra(NO_MERGE)).mismatches, []);
});

test('AC8: the summary prints the policy decisions line', T, () => {
  const base = mkdtempSync(join(tmpdir(), 'replay-pol-cli-')), home = join(base, '.factory');
  try {
    const ledger = new Ledger(join(home, 'ledger.db'));
    const d = mergeDecision(FACTS);
    ledger.append({ stream: 'run:r1', type: 'integration.merge-decision', actor: 'factory', payload: { auto: d.auto, reasons: d.reasons, prUrl: 'u', facts: FACTS } });
    ledger.close();
    const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'scripts', 'replay.ts'), '--home', home], { encoding: 'utf8', timeout: 15_000 });
    assert.match(r.stdout, /^policy decisions: 0$/m);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
