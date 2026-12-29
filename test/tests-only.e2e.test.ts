import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { createWork, loadWork, proposePlan, workStream } from '../src/agents/supervisor.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';
const ROOT = join(import.meta.dirname, '..');
const T = { timeout: 120_000 };
const REQUEST = 'Strengthen the tests of max(a, b) in src/max.js: today its only test checks that it is a function.\n\n- Given 1 and 2 when max is called then it returns 2\n- Given 3 and 1 when max is called then it returns 3';
const SLUGIFY = 'Add a slugify(text) function so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"';
const ISSUE = { repo: 'acme/textkit', number: 12, url: 'https://github.com/acme/textkit/issues/12', authorAssociation: 'MEMBER', injection: [] };
const GITHUB = 'https://github.com/acme/textkit.git';
const TEST = 'test/max.test.js';
const HEAD = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { max } from '../src/max.js';\ntest('max is a function', () => assert.equal(typeof max, 'function'));\n";
const TESTS = {
  good: `${HEAD}test('returns the larger number', () => { assert.equal(max(1, 2), 2); assert.equal(max(3, 1), 3); });\n`,
  weak: `${HEAD}test('returns a number', () => assert.equal(typeof max(1, 2), 'number'));\n`,
  red: `${HEAD}test('returns the smaller number', () => assert.equal(max(1, 2), 1));\n`,
};
const M1 = 'a < b ? a : b', M2 = '? b : a';
const PLANNED = [
  { file: 'src/max.js', original: 'a > b ? a : b', replacement: M1, breaks: 'AC1: returns the larger number' },
  { file: 'src/max.js', original: '? a : b', replacement: M2, breaks: 'AC2: returns the larger number' },
  { file: TEST, original: 'max is a function', replacement: 'nothing', breaks: 'AC1' },
];
const UNPLANTABLE = [
  { file: 'src/max.js', original: 'nowhere in the file', replacement: 'x', breaks: 'AC1' },
  { file: 'src/missing.js', original: 'return', replacement: 'x', breaks: 'AC2' },
];
const FINDING = 'FINDING-7: no test covers equal arguments';
const AGENTS = ['spec-writer', 'architect', 'mistake-planner', 'test-engineer', 'developer', 'reviewer', 'security', 'auditor'];
const bin = mkdtempSync(join(tmpdir(), 'lightsoff-gh-'));
writeFileSync(join(bin, 'gh'), `#!/bin/sh\ncase "$1 $2" in\n  "pr create") echo "https://github.com/acme/textkit/pull/7" ;;\n  "pr checks") echo '[{"name":"test","bucket":"pass"}]' ;;\n  *) echo '[]' ;;\nesac\n`);
chmodSync(join(bin, 'gh'), 0o755);
process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
const done = (output: unknown): DriverResult => ({ ok: true, output, rawText: JSON.stringify(output), usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } });
interface Opts { tests?: (keyof typeof TESTS)[]; source?: boolean; plan?: object[]; changes?: boolean; loops?: number; kind?: boolean }
class TestsOnlyDriver extends MockDriver {
  readonly prompts: { role: string; prompt: string }[] = [];
  readonly o: Opts;
  constructor(o: Opts) { super(0); this.o = o; }
  override async run(req: DriverRequest): Promise<DriverResult> {
    const role = req.contract.role;
    this.prompts.push({ role, prompt: req.prompt });
    const n = this.prompts.filter((p) => p.role === role).length;
    if (!this.o.kind) return super.run(req);
    if (role === 'mistake-planner') return done({ mistakes: this.o.plan ?? PLANNED });
    if (role === 'test-engineer') {
      writeFileSync(join(req.cwd, TEST), TESTS[this.o.tests?.[n - 1] ?? this.o.tests?.at(-1) ?? 'good']);
      if (this.o.source) writeFileSync(join(req.cwd, 'src/max.js'), 'export const max = (a, b) => (a > b ? a : b);\n');
      return done({ testsAdded: [{ file: TEST, name: 'returns the larger number', coversAc: 'AC1' }], expectedFailureReason: 'none: the code already works', notes: [] });
    }
    if (role === 'reviewer' && this.o.changes && n === 1) return done({ verdict: 'request-changes', summary: 'missing case', findings: [{ severity: 'major', file: TEST, line: 1, message: FINDING }] });
    if (role === 'reviewer') return done({ verdict: 'approve', summary: 'ok', findings: [] });
    return super.run(req);
  }
}
async function setup(o: Opts) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-tonly-')), repo = join(base, 'textkit'), home = join(base, '.factory');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  writeFileSync(join(repo, 'src/max.js'), 'export function max(a, b) {\n  return a > b ? a : b;\n}\n');
  writeFileSync(join(repo, TEST), HEAD);
  execFileSync('git', ['-C', repo, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, '-c', 'user.name=demo', '-c', 'user.email=demo@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'max'], { stdio: 'ignore' });
  const driver = new TestsOnlyDriver(o);
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home });
  config.drivers.default = 'manifest';
  if (o.loops !== undefined) config.pipeline.maxReviewLoops = o.loops;
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot();
  factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = `url.${repo}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = GITHUB;
  const m = factory.manifest()!;
  factory.manifest = () => ({ ...m, repos: m.repos.map((r) => ({ ...r, location: GITHUB })), permissions: { ...m.permissions, push: true, openPr: 'draft' } });
  const workId = await factory.submitWork({ title: 'max', request: o.kind ? REQUEST : SLUGIFY, mode: 'request', issue: ISSUE, ...(o.kind ? { kind: 'tests-only' as const } : {}) });
  const work = () => factory.projector.state.works[workId];
  for (let i = 0; work()?.status !== 'awaiting-approval' && !work()?.runIds.length && i < 600; i++) await new Promise((r) => setTimeout(r, 50));
  if (work()?.status === 'awaiting-approval') factory.approvePlan(workId);
  await factory.idle(60_000);
  const runId = work().runIds.at(-1)!;
  const events = (type: string) => factory.deps.ledger.stream(runStream(runId)).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);
  const mirror = join(home, 'mirrors', readdirSync(join(home, 'mirrors')).find((d) => d.endsWith('.git'))!);
  const completed = events('slice.completed')[0];
  const log = completed ? execFileSync('git', ['-C', mirror, 'log', '--format=%x00%s', '--name-only', `${String(events('slice.started')[0].base)}..${String(completed.head)}`], { encoding: 'utf8' }) : '';
  const commits = log.split('\0').slice(1).map((c) => c.trim().split('\n').filter(Boolean));
  const prompts = (role: string) => driver.prompts.filter((p) => p.role === role).map((p) => p.prompt);
  const roles = driver.prompts.map((p) => p.role).filter((r) => AGENTS.includes(r));
  const error = String(events('run.failed')[0]?.error ?? '');
  return { events, commits, prompts, roles, error, status: events('run.completed')[0]?.status };
}
type Result = Awaited<ReturnType<typeof setup>>;
const runs = new Map<string, Promise<Result>>();
const once = (key: string, o: Opts) => runs.get(key) ?? runs.set(key, setup(o)).get(key)!;
const good = () => once('good', { kind: true });
const ordinary = () => once('ordinary', {});
const decision = (r: Result) => r.events('integration.merge-decision')[0] as { auto: boolean; facts: { noBehaviourChange?: boolean } };
test('AC1: a tests-only plan has mistake-planner and test-engineer in place of test-engineer and developer', T, () => {
  const deps = createDeps(structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-plan-')), '.factory') }), { mock: new MockDriver(0) });
  const manifest = { constraints: { maxChangedLines: 200, maxFiles: 8 } } as never, c = { track: 'S', factors: [] } as never;
  assert.deepEqual(proposePlan(deps, c, manifest, [], [], 'tests-only').stages, ['spec-writer', 'mistake-planner', 'test-engineer', 'reviewer', 'security', 'integrator', 'auditor']);
  assert.deepEqual(proposePlan(deps, c, manifest).stages, ['spec-writer', 'test-engineer', 'developer', 'reviewer', 'security', 'integrator', 'auditor']);
});
test('AC2: a tests-only run plans mistakes, writes tests, reviews and completes without a developer', T, async () => {
  const r = await good();
  assert.deepEqual(r.roles, ['spec-writer', 'mistake-planner', 'test-engineer', 'reviewer', 'security', 'auditor']);
  assert.equal(r.status, 'completed', r.error);
});
test('AC2: every commit on a tests-only slice changes test files only', T, async () => {
  const r = await good();
  assert.ok(r.commits.length > 0, 'the slice has commits');
  assert.deepEqual(r.commits.map((c) => c.slice(1).filter((f) => !f.startsWith('test/'))), r.commits.map(() => []));
});
test('AC2: slice.mistakes records the outcome of each planted mistake and the refused ones', T, async () => {
  const r = await good();
  assert.deepEqual(r.events('slice.mistakes'), [{
    sliceId: 'S1',
    outcomes: [{ file: 'src/max.js', breaks: PLANNED[0].breaks, outcome: 'only-new-tests' }, { file: 'src/max.js', breaks: PLANNED[1].breaks, outcome: 'caught' }],
    refused: [{ file: TEST, reason: "not one of the slice's source files" }],
  }]);
});
test('AC3: no test-engineer prompt quotes a planned mistake; the reviewer prompt lists each mistake with its outcome', T, async () => {
  const r = await good();
  assert.ok(r.prompts('test-engineer').length > 0);
  assert.deepEqual(r.prompts('test-engineer').filter((p) => p.includes(M1) || p.includes(M2)), []);
  const review = r.prompts('reviewer').join('\n');
  assert.ok(review.includes(M1) && review.includes(M2) && review.includes('only-new-tests') && review.includes('caught'), review.slice(0, 3000));
});
test('AC4: tests that catch no mistake are committed and sent back with the gate detail, then the run completes', T, async () => {
  const r = await once('weak', { kind: true, tests: ['weak', 'good'] });
  assert.equal(r.events('slice.review-loop').length, 1);
  assert.equal(r.prompts('test-engineer').length, 2);
  const again = r.prompts('test-engineer')[1];
  assert.ok(again.includes('catch none of the 2 planted mistake(s)'), again.slice(-2000));
  assert.ok(!again.includes(M1) && !again.includes(M2));
  assert.equal(r.commits.filter((c) => c[0].startsWith('test-engineer:')).length, 2);
  assert.equal(r.status, 'completed', r.error);
});
test('AC4: with no review loop left, tests that catch no mistake fail the run with the gate detail', T, async () => {
  const r = await once('weak-final', { kind: true, tests: ['weak'], loops: 0 });
  assert.equal(r.status, 'failed');
  assert.match(r.error, /the new tests catch none of the 2 planted mistake\(s\)/);
});
test('AC5: tests that fail on the unchanged code fail the run before any mistake is planted', T, async () => {
  const r = await once('red', { kind: true, tests: ['red'] });
  assert.deepEqual(r.roles.slice(0, 3), ['spec-writer', 'mistake-planner', 'test-engineer']);
  assert.match(r.error, /tests failing/);
  assert.deepEqual([r.status, r.events('slice.mistakes').length, r.roles.includes('developer')], ['failed', 0, false]);
});
test('AC5: a test engineer that changes a source file fails the run before any mistake is planted', T, async () => {
  const r = await once('source', { kind: true, source: true });
  assert.deepEqual(r.roles.slice(0, 3), ['spec-writer', 'mistake-planner', 'test-engineer']);
  assert.match(r.error, /non-test files changed: src\/max\.js/);
  assert.deepEqual([r.status, r.events('slice.mistakes').length, r.roles.includes('developer')], ['failed', 0, false]);
});
test('AC6: when every planned mistake is refused the run fails right after the mistake planner', T, async () => {
  const r = await once('refused', { kind: true, plan: UNPLANTABLE });
  assert.deepEqual(r.roles.filter((x) => x !== 'auditor'), ['spec-writer', 'mistake-planner']);
  assert.equal(r.status, 'failed');
  assert.match(r.error, /none of the 2 planned mistake\(s\) could be planted/);
});
test('AC7: a reviewer request sends its findings to the test engineer and the mistakes are planted again', T, async () => {
  const r = await once('changes', { kind: true, changes: true });
  assert.equal(r.events('slice.review-loop').length, 1);
  assert.equal(r.prompts('test-engineer').length, 2);
  assert.ok(r.prompts('test-engineer')[1].includes(FINDING));
  assert.deepEqual([r.events('slice.mistakes').length, r.status], [2, 'completed']);
});
test('AC8: tests-only work from an issue has noBehaviourChange in its merge facts and is not merged automatically', T, async () => {
  const d = decision(await good());
  assert.deepEqual([d.facts.noBehaviourChange, d.auto], [true, false]);
});
test('AC8/AC10: ordinary work runs as today, with a developer, no mistakes and noBehaviourChange false', T, async () => {
  const r = await ordinary();
  assert.deepEqual(r.roles, ['spec-writer', 'test-engineer', 'developer', 'reviewer', 'security', 'auditor']);
  assert.deepEqual([r.status, r.events('slice.mistakes').length], ['completed', 0]);
  assert.equal(decision(r).facts.noBehaviourChange, false);
});
test('AC9: every part of a split tests-only work is tests-only', T, () => {
  const deps = createDeps(structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-split-')), '.factory') }), { mock: new MockDriver(0) });
  const factory = new Factory(deps);
  factory.boot();
  const id = createWork(deps, { title: 'parent', request: REQUEST, mode: 'request', grants: ['docs/**'], kind: 'tests-only' });
  const items = [{ key: 'a', title: 'a', request: REQUEST, dependsOn: [] }, { key: 'b', title: 'b', request: REQUEST, dependsOn: ['a'] }];
  deps.ledger.append({ stream: workStream(id), type: 'work.split.needed', actor: 'agent:supervisor', payload: { score: 9 } });
  deps.ledger.append({ stream: workStream(id), type: 'work.split.proposed', actor: 'agent:supervisor', payload: { items } });
  const { children } = factory.approveSplit(id);
  assert.deepEqual(children.map((c) => loadWork(deps, c.workId)?.kind), ['tests-only', 'tests-only']);
});
