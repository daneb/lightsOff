import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import * as pipeline from '../src/agents/pipeline.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';
const designPathsGate: typeof pipeline.designPathsGate = (...a) => pipeline.designPathsGate(...a);
const ROOT =join(import.meta.dirname, '..');
const T = { timeout: 120_000 };
const U = { timeout: 10_000 };
const GLOBS = ['src/safety/**'];
const S1 = { id: 'S1', sourcePaths: ['src/safety/a.ts'], testPaths: [] as string[] };
const S2 = { id: 'S2', sourcePaths: [] as string[], testPaths: ['src/safety/a.test.ts'] };
const PASS = 'slice paths avoid protected paths';
const TEST = 'test/max.test.js';
const HEAD = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { max } from '../src/max.js';\ntest('max is a function', () => assert.equal(typeof max, 'function'));\n";
const GOOD = `${HEAD}test('returns the larger number', () => { assert.equal(max(1, 2), 2); assert.equal(max(3, 1), 3); });\n`;
const REQUEST = 'Strengthen the tests of max(a, b) in src/max.js: today its only test checks that it is a function.\n\n- Given 1 and 2 when max is called then it returns 2\n- Given 3 and 1 when max is called then it returns 3';
/** Track M (new dependency + migration + session), so the plan includes the architect. */
const M_REQUEST = `${REQUEST}\n\nThis adds a new dependency on zod and changes the database schema and the login session.`;
const PLANNED = [{ file: 'src/max.js', original: 'a > b ? a : b', replacement: 'a < b ? a : b', breaks: 'AC1: returns the larger number' }];
const done = (output: unknown): DriverResult => ({ ok: true, output, rawText: JSON.stringify(output), usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } });
class DesignDriver extends MockDriver {
  readonly source: boolean;
  constructor(source: boolean) { super(0); this.source = source; }
  override async run(req: DriverRequest): Promise<DriverResult> {
    const role = req.contract.role;
    if (role === 'architect') {
      const res = await super.run(req);
      const out = res.output as { slices: { sourcePaths: string[]; testPaths: string[] }[] };
      const slices = [{ ...out.slices[0], sourcePaths: ['src/max.js'], testPaths: [TEST] }];
      return { ...res, output: { ...out, slices }, rawText: JSON.stringify({ ...out, slices }) };
    }
    if (role === 'mistake-planner') return done({ mistakes: PLANNED });
    if (role === 'test-engineer') {
      writeFileSync(join(req.cwd, TEST), GOOD);
      if (this.source) writeFileSync(join(req.cwd, 'src/max.js'), 'export const max = (a, b) => (a > b ? a : b);\n');
      return done({ testsAdded: [{ file: TEST, name: 'returns the larger number', coversAc: 'AC1' }], expectedFailureReason: 'none: the code already works', notes: [] });
    }
    if (role === 'reviewer') return done({ verdict: 'approve', summary: 'ok', findings: [] });
    return super.run(req);
  }
}
async function until(pred: () => boolean, what: string, ms = 90_000) {
  for (const end = Date.now() + ms; !pred(); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
}
async function setup(o: { kind: boolean; source?: boolean }) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-dpaths-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  writeFileSync(join(repo, 'src/max.js'), 'export function max(a, b) {\n  return a > b ? a : b;\n}\n');
  writeFileSync(join(repo, TEST), HEAD);
  execFileSync('git', ['-C', repo, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, '-c', 'user.name=demo', '-c', 'user.email=demo@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'max'], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  config.protectedPaths = [...config.protectedPaths, 'src/max.js'];
  const factory = new Factory(createDeps(config, { mock: new DesignDriver(o.source ?? false) }));
  factory.boot(); factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const workId = await factory.submitWork({ title: 'max', request: M_REQUEST, mode: 'request', ...(o.kind ? { kind: 'tests-only' as const } : {}) });
  const work = () => factory.projector.state.works[workId];
  await until(() => work()?.status === 'awaiting-approval' || (work()?.runIds.length ?? 0) > 0, 'plan');
  if (!work().runIds.length) factory.approvePlan(workId);
  await until(() => work().runIds.length > 0, 'dispatch');
  const runId = work().runIds[0];
  const status = () => factory.projector.state.runs[runId]?.status ?? '';
  await until(() => ['completed', 'failed', 'halted'].includes(status()), 'run to end');
  await factory.idle(60_000);
  const events = (type: string) => factory.deps.ledger.stream(runStream(runId)).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);
  return { status: status(), events, error: String(events('run.failed')[0]?.error ?? '') };
}
test('AC1: ordinary work fails the gate naming each slice with its protected source and test paths', U, () => {
  const r = designPathsGate([S1, S2], GLOBS, []);
  assert.deepEqual([r.gate, r.passed, r.detail], ['protected-paths', false, 'slices list protected paths: S1 (src/safety/a.ts); S2 (src/safety/a.test.ts)']);
});
test('AC2: tests-only work counts only testPaths, and a slice with only protected sourcePaths passes', U, () => {
  const r = designPathsGate([S1, S2], GLOBS, [], 'tests-only');
  assert.deepEqual([r.gate, r.passed, r.detail], ['protected-paths', false, 'slices list protected paths: S2 (src/safety/a.test.ts)']);
  const alone = designPathsGate([S1], GLOBS, [], 'tests-only');
  assert.deepEqual([alone.gate, alone.passed, alone.detail], ['protected-paths', true, PASS]);
});
test('AC3: slices with no protected paths, or only granted ones, pass the gate', U, () => {
  const none = designPathsGate([{ id: 'S1', sourcePaths: ['src/lib/b.ts'], testPaths: ['test/b.test.ts'] }], GLOBS, []);
  const granted = designPathsGate([S1, S2], GLOBS, ['src/safety/**']);
  const grantedTestsOnly = designPathsGate([S1, S2], GLOBS, ['src/safety/*.test.ts'], 'tests-only');
  assert.deepEqual([none.gate, none.passed, none.detail], ['protected-paths', true, PASS]);
  assert.deepEqual([granted.gate, granted.passed, granted.detail], ['protected-paths', true, PASS]);
  assert.deepEqual([grantedTestsOnly.gate, grantedTestsOnly.passed, grantedTestsOnly.detail], ['protected-paths', true, PASS]);
});
test('AC4: a tests-only run whose slice lists a protected source file completes and plants a mistake there', T, async () => {
  const r = await setup({ kind: true });
  assert.equal(r.status, 'completed', r.error);
  assert.deepEqual(r.events('slice.mistakes').map((e) => e.outcomes), [[{ file: 'src/max.js', breaks: PLANNED[0].breaks, outcome: 'only-new-tests' }]]);
});
test('AC5: a tests-only run whose test engineer changes the protected source halts without completing the slice', T, async () => {
  const r = await setup({ kind: true, source: true });
  assert.equal(r.status, 'halted', r.error);
  assert.equal(r.events('slice.completed').length, 0);
});
test('AC6: an ordinary run with a slice listing a protected source file fails at the design stage', T, async () => {
  const r = await setup({ kind: false });
  assert.equal(r.status, 'failed');
  assert.equal(r.error, 'design stage failed: slices list protected paths: S1 (src/max.js)');
});
