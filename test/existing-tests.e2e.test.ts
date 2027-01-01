import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { KEEP_EXISTING_TESTS } from '../src/agents/existing-tests.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

const ROOT = join(import.meta.dirname, '..');
const OLD = 'test/capitalize.test.js';
const RULE = "Don't change existing tests.";
const DETAIL = `the constraints keep existing tests as they are, but these were changed: ${OLD}`;
const opts = { timeout: 120_000 };
type Opts = { rule: boolean; change?: 'first' | 'revision' };

/** Changes an old test in the first test stage, or in the revision that a rejecting review asks for. */
class OldTestDriver extends MockDriver {
  prompts: { role: string; prompt: string }[] = [];
  readonly o: Opts;
  constructor(o: Opts) { super(0); this.o = o; }
  override async run(req: DriverRequest): Promise<DriverResult> {
    const role = req.contract.role;
    const nth = this.prompts.filter((p) => p.role === role).length;
    this.prompts.push({ role, prompt: req.prompt });
    const done = (output: unknown): DriverResult => ({ ok: true, output, rawText: '', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } });
    if (role === 'reviewer' && nth === 0 && this.o.change === 'revision') {
      return done({ verdict: 'request-changes', summary: 's', findings: [{ severity: 'major', file: 'test/slugify.test.js', line: 1, message: 'add a case' }] });
    }
    const out = role === 'test-engineer' && nth > 0 ? done({ testsAdded: [{ file: 'test/slugify.test.js', name: 'slugify', coversAc: 'AC1' }], expectedFailureReason: 'none', notes: [] }) : await super.run(req);
    if (role === 'spec-writer' && this.o.rule) (out.output as { constraints: string[] }).constraints.push(RULE);
    if (role === 'test-engineer' && this.o.change === (nth === 0 ? 'first' : 'revision')) {
      const file = join(req.cwd, OLD);
      writeFileSync(file, readFileSync(file, 'utf8').replace(/test\('/, "test('renamed: "));
    }
    return out;
  }
}

async function runWith(o: Opts) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-old-tests-'));
  const repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const driver = new OldTestDriver(o);
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot();
  factory.startSetup();
  for (const a of ['mock', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const workId = await factory.submitWork({
    title: 'slugify', mode: 'request',
    request: 'Add a slugify(text) function so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nNon-goals: transliteration. Constraint: no new dependencies.',
  });
  await factory.idle();
  const state = factory.projector.state;
  return { run: state.runs[state.works[workId].runIds[0]], of: (role: string) => driver.prompts.filter((p) => p.role === role).map((p) => p.prompt) };
}

test('a first test stage that changes an old test against the rule fails the run', opts, async () => {
  const { run, of } = await runWith({ rule: true, change: 'first' });
  assert.equal(run.haltReason, `slice S1: test stage failed (${DETAIL})`);
  assert.equal(of('developer').length, 0);
});

test('a test revision that changes an old test against the rule fails the run', opts, async () => {
  const { run, of } = await runWith({ rule: true, change: 'revision' });
  assert.equal(run.haltReason, `slice S1: test revision failed (${DETAIL})`);
  assert.equal(of('test-engineer').length, 2);
  for (const p of of('test-engineer')) assert.ok(p.includes(KEEP_EXISTING_TESTS));
});

test('with the rule and untouched old tests the run completes, and the reviewer sees the constraints', opts, async () => {
  const { run, of } = await runWith({ rule: true });
  assert.equal(run.status, 'completed', run.haltReason);
  assert.ok(of('reviewer')[0].includes(RULE));
});

test('without the rule, old tests may change as today and the agents are not told about it', opts, async () => {
  const { run, of } = await runWith({ rule: false, change: 'first' });
  assert.equal(run.status, 'completed', run.haltReason);
  assert.ok(!of('test-engineer')[0].includes(KEEP_EXISTING_TESTS));
});
