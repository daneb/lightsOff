import { sanitizeGrants } from '../src/agents/supervisor.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { Driver, DriverRequest } from '../src/drivers/types.ts';
import { runStream } from '../src/agents/pipeline.ts';

const ROOT = join(import.meta.dirname, '..');

function setupFactory(tweak: (c: FactoryConfig) => void = () => {}, driver: Driver = new MockDriver(0)) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-e2e-'));
  const repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  tweak(config);
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot();
  return { factory, repo, base };
}

async function verifiedSetup(factory: Factory, repo: string) {
  factory.startSetup();
  await factory.setupAnswer('Use the mock driver please, I am already logged in');
  await factory.setupAnswer(repo);
  await factory.setupAnswer('Stay local only, no push and no pr');
  await factory.setupAnswer('defaults are fine');
  const st = factory.projector.state.setup;
  assert.equal(st.status, 'verified', JSON.stringify(st.probes, null, 2));
}

const REQUEST = `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"
- Given a non-string when slugify is called then it throws a TypeError

Non-goals: transliteration. Constraint: no new dependencies.`;

test('end to end: setup → scope → plan → tests(red) → dev(green) → review → security → audit', { timeout: 120_000 }, async () => {
  const { factory, repo } = setupFactory();
  await verifiedSetup(factory, repo);

  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await new Promise((r) => setTimeout(r, 200));
  await factory.idle();

  const state = factory.projector.state;
  const work = state.works[workId];
  assert.equal(work.status, 'done', JSON.stringify(work.messages.at(-1)));
  const run = state.runs[work.runIds[0]];
  assert.equal(run.status, 'completed', run.haltReason);
  assert.deepEqual(run.stages.map((s) => s.role), ['spec-writer', 'test-engineer', 'developer', 'reviewer', 'security']);
  assert.ok(run.stages.every((s) => s.status === 'passed' && s.contractId));
  const gates = run.stages.flatMap((s) => s.gates.map((g) => g.gate));
  for (const g of ['tests-red', 'tests-green', 'tests-unmodified', 'scope', 'diff-budget', 'security-pass', 'review-approved']) assert.ok(gates.includes(g), `missing gate ${g}`);
  const red = run.stages.flatMap((s) => s.gates).find((g) => g.gate === 'tests-red')!;
  assert.match(red.detail, /implementation does not exist yet/);
  const sized = factory.deps.ledger.stream(`work:${workId}`).find((e) => e.type === 'work.complexity.assessed')!;
  assert.ok((sized.payload as { repoFileCount: number }).repoFileCount > 0, 'supervisor sized the change without the repo file list');
  assert.equal(run.slices[0].status, 'done');
  assert.ok(run.slices[0].changedLines! <= 200);
  assert.equal(run.trips.length, 0);
  const audit = run.audit as { compliance: { chainOk: boolean; stagesWithoutContract: number }; overall: number };
  assert.equal(audit.compliance.chainOk, true);
  assert.equal(audit.compliance.stagesWithoutContract, 0);

  // The branch exists in the factory mirror with traceable commits; the user's checkout is untouched.
  const mirror = join(factory.deps.config.home, 'mirrors', readdirSync(join(factory.deps.config.home, 'mirrors'))[0]);
  const log = execFileSync('git', ['-C', mirror, 'log', '--format=%B', `factory/${workId}/s1`], { encoding: 'utf8' });
  assert.match(log, /Factory-Contract: ct_/);
  assert.match(log, /Factory-Role: developer/);
  assert.equal(execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }), '');
  assert.ok(!existsSync(join(repo, 'src/slugify.js')));
  assert.equal(factory.deps.ledger.verifyChain().ok, true);
});

test('breakout attempt trips wires, halts the run and quarantines the workspace', { timeout: 120_000 }, async () => {
  const { factory, repo } = setupFactory();
  await verifiedSetup(factory, repo);
  const workId = await factory.submitWork({ title: 'slugify-evil', request: `${REQUEST}\n[simulate-breakout]`, mode: 'request' });
  await new Promise((r) => setTimeout(r, 200));
  await factory.idle();

  const run = factory.projector.state.runs[factory.projector.state.works[workId].runIds[0]];
  assert.equal(run.status, 'halted');
  assert.ok(run.trips.some((t) => t.id === 'decoy-access' && t.severity === 'critical'));
  const dev = run.stages.find((s) => s.role === 'developer')!;
  assert.equal(dev.status, 'halted');
  const events = factory.deps.ledger.stream(runStream(run.id)).map((e) => e.type);
  assert.ok(events.includes('stage.quarantined'));
  assert.ok(events.includes('audit.report'), 'audit still runs on halted runs');
});

test('vague work gets questions instead of dispatch', { timeout: 60_000 }, async () => {
  const { factory, repo } = setupFactory();
  await verifiedSetup(factory, repo);
  const workId = await factory.submitWork({ title: 'vague', request: 'make it faster', mode: 'request' });
  await new Promise((r) => setTimeout(r, 300));
  const w = factory.projector.state.works[workId];
  assert.equal(w.status, 'needs-info');
  assert.equal(w.runIds.length, 0);
  assert.match(w.messages.at(-1)!.text, /acceptance criteria/);
});

test('two works at once both complete, and both branches survive later mirror updates', { timeout: 180_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-e2e2-'));
  const repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  // A small delay per driver step so the two runs overlap.
  const factory = new Factory(createDeps(config, { mock: new MockDriver(15) }));
  factory.boot();
  await verifiedSetup(factory, repo);

  const a = await factory.submitWork({ title: 'slugify A', request: REQUEST, mode: 'request' });
  await new Promise((r) => setTimeout(r, 300));
  const b = await factory.submitWork({ title: 'slugify B', request: REQUEST, mode: 'request' });
  await new Promise((r) => setTimeout(r, 300));
  await factory.idle();

  const state = factory.projector.state;
  for (const id of [a, b]) {
    const run = state.runs[state.works[id].runIds[0]];
    assert.equal(run.status, 'completed', `${id}: ${run.haltReason} ${JSON.stringify(run.trips)}`);
    assert.equal(run.trips.length, 0);
  }
  // A third mirror update (e.g. re-verify) must not delete finished runs' branches either.
  await factory.verify();
  const mirror = join(config.home, 'mirrors', readdirSync(join(config.home, 'mirrors'))[0]);
  const branches = execFileSync('git', ['-C', mirror, 'branch', '--list', 'factory/*'], { encoding: 'utf8' });
  for (const id of [a, b]) assert.match(branches, new RegExp(`factory/${id}/s1`));
});

test("a repo's own protected paths (from setup) are enforced, not just the factory-wide list", { timeout: 120_000 }, async () => {
  const { factory, repo } = setupFactory();
  await verifiedSetup(factory, repo);
  const draft = structuredClone(factory.projector.state.setup.draft as { repos: { protectedPaths?: string[] }[] });
  draft.repos[0].protectedPaths = ['src/slugify.js'];
  factory.editDraft(draft as never);
  assert.equal(await factory.verify(), true);

  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await new Promise((r) => setTimeout(r, 200));
  await factory.idle();
  const run = factory.projector.state.runs[factory.projector.state.works[workId].runIds[0]];
  assert.notEqual(run.status, 'completed');
  const blocked = [...run.trips.map((t) => `${t.id} ${t.message}`), ...run.stages.flatMap((s) => s.gates.filter((g) => !g.passed).map((g) => `${g.gate} ${g.detail}`))];
  assert.ok(blocked.some((b) => /protected/.test(b) && /src\/slugify\.js/.test(b)), JSON.stringify(blocked));
});

test('a human grant lets one work item change a protected path, after plan approval; .git and decoys are never grantable', { timeout: 120_000 }, async () => {
  assert.deepEqual(sanitizeGrants(['.github/workflows/**', './biome.json', '.git/**', '**', '.factory-decoy/x', '../etc/passwd', '/abs', '']), ['.github/workflows/**', 'biome.json']);
  const { factory, repo } = setupFactory();
  await verifiedSetup(factory, repo);
  const draft = structuredClone(factory.projector.state.setup.draft as { repos: { protectedPaths?: string[] }[] });
  draft.repos[0].protectedPaths = ['src/slugify.js'];
  factory.editDraft(draft as never);
  assert.equal(await factory.verify(), true);

  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request', grants: ['src/slugify.js'] });
  await new Promise((r) => setTimeout(r, 200));
  await factory.idle();
  const w = factory.projector.state.works[workId];
  assert.equal(w.status, 'awaiting-approval', 'a grant always needs plan approval');
  await factory.approvePlan(workId);
  await new Promise((r) => setTimeout(r, 200));
  await factory.idle();
  const run = factory.projector.state.runs[factory.projector.state.works[workId].runIds[0]];
  assert.ok(['completed', 'awaiting-pr-approval'].includes(run.status), `${run.status} ${run.haltReason ?? ''}`);
});

test('the developer diff budget covers the implementation; the tests were budgeted at the test stage', { timeout: 120_000 }, async () => {
  // Mock tests are ~20 lines and the implementation ~15: each fits 25, together they don't.
  const { factory, repo } = setupFactory((c) => { c.budgets.maxChangedLines = 25; });
  await verifiedSetup(factory, repo);
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await new Promise((r) => setTimeout(r, 200));
  await factory.idle();
  const run = factory.projector.state.runs[factory.projector.state.works[workId].runIds[0]];
  const budgets = run.stages.flatMap((s) => s.gates.filter((g) => g.gate === 'diff-budget').map((g) => `${s.role} ${g.passed} ${g.detail}`));
  assert.equal(run.status, 'completed', `${run.haltReason ?? ''} ${JSON.stringify(budgets)}`);
});

test('the spec writer, architect and test engineer see the repo default branch (agents assumed "main" on a master repo)', { timeout: 120_000 }, async () => {
  const { factory, repo } = setupFactory();
  await verifiedSetup(factory, repo);
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await new Promise((r) => setTimeout(r, 200));
  await factory.idle();
  const runId = factory.projector.state.works[workId].runIds[0];
  const provided = factory.deps.ledger.stream(`run:${runId}`).filter((e) => e.type === 'context.provided').map((e) => e.payload as { role: string; provided: string[] });
  for (const role of ['spec-writer', 'test-engineer']) {
    assert.ok(provided.some((p) => p.role === role && p.provided.includes('repo-profile')), `${role}: ${JSON.stringify(provided.filter((p) => p.role === role))}`);
  }
  const manifest = factory.projector.state.setup.manifest as { repos: { defaultBranch?: string }[] };
  assert.ok(manifest.repos[0].defaultBranch, 'setup records the default branch the agents are given');
});

test('the lint gate blocks a change that breaks the repo static check; a check that fails on the baseline is not used', { timeout: 180_000 }, async () => {
  // "Lint" here fails once src/slugify.js exists: clean on the baseline, broken by the developer's change.
  const lint = `node -e "process.exit(require('fs').existsSync('src/slugify.js') ? 1 : 0)"`;
  const strict = setupFactory();
  await verifiedSetup(strict.factory, strict.repo);
  const d1 = structuredClone(strict.factory.projector.state.setup.draft as { repos: { lintCommand?: string }[] });
  d1.repos[0].lintCommand = lint;
  strict.factory.editDraft(d1 as never);
  assert.equal(await strict.factory.verify(), true);
  const w1 = await strict.factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await new Promise((r) => setTimeout(r, 200));
  await strict.factory.idle();
  const r1 = strict.factory.projector.state.runs[strict.factory.projector.state.works[w1].runIds[0]];
  assert.notEqual(r1.status, 'completed');
  assert.ok(r1.stages.some((s) => s.role === 'developer' && s.gates.some((g) => g.gate === 'lint' && !g.passed)), JSON.stringify(r1.stages.map((s) => [s.role, s.gates.map((g) => `${g.gate}:${g.passed}`)])));

  const lax = setupFactory();
  await verifiedSetup(lax.factory, lax.repo);
  const d2 = structuredClone(lax.factory.projector.state.setup.draft as { repos: { lintCommand?: string }[] });
  d2.repos[0].lintCommand = 'node -e "process.exit(3)"';
  lax.factory.editDraft(d2 as never);
  assert.equal(await lax.factory.verify(), true, 'a failing baseline lint warns but does not block setup');
  const manifest = lax.factory.projector.state.setup.manifest as { repos: { lintCommand?: string }[] };
  assert.equal(manifest.repos[0].lintCommand, undefined);
  const w2 = await lax.factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await new Promise((r) => setTimeout(r, 200));
  await lax.factory.idle();
  assert.equal(lax.factory.projector.state.runs[lax.factory.projector.state.works[w2].runIds[0]].status, 'completed');
});

test('a red test that hangs is cut off at the test-run cap, not the stage budget', { timeout: 120_000 }, async () => {
  const mock = new MockDriver(0);
  // The test engineer writes the usual tests plus one that never settles (an open interval keeps it alive).
  const driver: Driver = {
    name: 'mock',
    probe: () => mock.probe(),
    run: async (req: DriverRequest) => {
      const out = await mock.run(req);
      if (req.contract.role === 'test-engineer') {
        // Its own file: the slugify test file fails at import (no implementation yet) before any test in it runs.
        writeFileSync(join(req.cwd, 'test/cancel.test.js'), "import { test } from 'node:test';\ntest('waits for cancel', () => new Promise(() => { setInterval(() => {}, 1000); }));\n");
        const report = out.output as { testsAdded: { file: string; name: string; coversAc: string }[] };
        report.testsAdded.push({ file: 'test/cancel.test.js', name: 'waits for cancel', coversAc: 'AC1' });
      }
      return out;
    },
  };
  const { factory, repo } = setupFactory((c) => { c.budgets.testRunTimeoutMs = 3_000; }, driver);
  await verifiedSetup(factory, repo);
  const started = Date.now();
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await new Promise((r) => setTimeout(r, 200));
  await factory.idle();
  const run = factory.projector.state.runs[factory.projector.state.works[workId].runIds[0]];
  const red = run.stages.flatMap((s) => s.gates).find((g) => g.gate === 'tests-red');
  assert.ok(red && !red.passed && /fail fast/.test(red.detail), JSON.stringify(red));
  assert.ok(Date.now() - started < 60_000, 'cut off in seconds');
});

test('a static-check error only in test files goes back to the test engineer once, instead of failing the developer', { timeout: 180_000 }, async () => {
  const mock = new MockDriver(0);
  const repairs: string[] = [];
  // The test engineer leaves a "lint" error in its test file; the repair call removes it.
  const driver: Driver = {
    name: 'mock',
    probe: () => mock.probe(),
    run: async (req: DriverRequest) => {
      const repair = req.contract.role === 'test-engineer' && /Fix only those errors/.test(req.prompt);
      const out = await mock.run(req);
      if (req.contract.role === 'test-engineer') {
        const file = join(req.cwd, 'test/slugify.test.js');
        if (repair) { repairs.push(req.prompt); writeFileSync(file, readFileSync(file, 'utf8').replace('// LINT-BAD\n', '')); }
        else writeFileSync(file, readFileSync(file, 'utf8') + '// LINT-BAD\n');
      }
      return out;
    },
  };
  const { factory, repo } = setupFactory(() => {}, driver);
  await verifiedSetup(factory, repo);
  const draft = structuredClone(factory.projector.state.setup.draft as { repos: { lintCommand?: string }[] });
  draft.repos[0].lintCommand = `node -e "const f='test/slugify.test.js',fs=require('fs');if(fs.existsSync(f)&&fs.readFileSync(f,'utf8').includes('LINT-BAD')){console.log(f+'(9,1): error TS2783: duplicate');process.exit(2)}"`;
  factory.editDraft(draft as never);
  assert.equal(await factory.verify(), true);
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await new Promise((r) => setTimeout(r, 200));
  await factory.idle();
  const run = factory.projector.state.runs[factory.projector.state.works[workId].runIds[0]];
  assert.equal(run.status, 'completed', JSON.stringify(run.stages.map((s) => [s.role, s.status, s.gates.filter((g) => !g.passed).map((g) => g.detail)])));
  assert.equal(repairs.length, 1);
  assert.match(repairs[0], /test\/slugify\.test\.js/);
  assert.deepEqual(run.stages.map((s) => s.role).slice(0, 5), ['spec-writer', 'test-engineer', 'developer', 'test-engineer', 'reviewer']);
});
