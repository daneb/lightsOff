import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';
import { runStream } from '../src/agents/pipeline.ts';

const FILE = 'test/slugify.test.js';
const WRONG = 'tests/test_earlier_exports_still_present';
const PASSING = "import { test } from 'node:test';\ntest('passes already', () => {});\n";
type Second = 'fix' | 'keep' | 'error';
type Opts = { second: Second; claimWrong?: boolean; factor?: number; passingFirst?: boolean };

/** Test engineer whose first report names a file it never wrote; its second turn does what `second` says. */
class Claimer extends MockDriver {
  prompts: string[] = [];
  #first?: DriverResult;
  readonly o: Opts;
  constructor(o: Opts) { super(0); this.o = o; }
  override async run(req: DriverRequest): Promise<DriverResult> {
    if (req.contract.role !== 'test-engineer') return super.run(req);
    this.prompts.push(req.prompt);
    const file = join(req.cwd, FILE), budget = req.contract.budgets.maxChangedLines;
    if (this.prompts.length > 1) {
      if (this.o.second === 'error') return { ok: false, rawText: '', error: 'correction turn crashed', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } };
      writeFileSync(file, readFileSync(file, 'utf8').split('\n').filter((l) => !l.startsWith('// pad')).join('\n'));
      const out = this.#first!.output as { testsAdded: { file: string }[] };
      return { ...this.#first!, output: this.o.second === 'fix' ? { ...out, testsAdded: out.testsAdded.filter((t) => t.file !== WRONG) } : out };
    }
    const first = await super.run(req);
    const out = first.output as { testsAdded: { file: string; name: string; coversAc: string }[] };
    if (this.o.claimWrong !== false) out.testsAdded = [...out.testsAdded, { file: WRONG, name: 'earlier exports still present', coversAc: 'AC1' }];
    if (this.o.passingFirst) writeFileSync(file, PASSING);
    const have = readFileSync(file, 'utf8').split('\n').length;
    for (let i = have; i < Math.ceil(budget * (this.o.factor ?? 0)); i++) appendFileSync(file, `// pad ${i}\n`);
    this.#first = first;
    return first;
  }
}

type Ev = { type: string; payload: Record<string, unknown> };

async function run(driver: Claimer) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-correct-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot(); factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const request = 'Add a slugify(text) function to textkit.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"';
  const workId = await factory.submitWork({ title: 'slugify', request, mode: 'request' });
  const work = () => factory.projector.state.works[workId];
  for (const end = Date.now() + 60_000; !work().runIds.length; await new Promise((r) => setTimeout(r, 50))) {
    if (Date.now() > end) throw new Error(`no dispatch: ${work().status} ${work().messages.at(-1)?.text}`);
    if (work().status === 'awaiting-approval') factory.approvePlan(workId);
  }
  await factory.idle();
  const runId = work().runIds[0];
  const all = factory.deps.ledger.stream(runStream(runId)) as unknown as Ev[];
  const events = all.filter((e) => e.payload?.role === 'test-engineer');
  const idx = (t: string) => events.findIndex((e) => e.type === t);
  const end = events.find((e) => e.type === 'stage.completed' || e.type === 'stage.failed')!;
  return {
    status: factory.projector.state.runs[runId].status, end, idx,
    corrected: events.find((e) => e.type === 'stage.corrected')?.payload,
    trimmed: events.find((e) => e.type === 'stage.trimmed')?.payload,
  };
}

const T = { timeout: 180_000 };

test('report correction: a fixed report completes the stage after exactly one more turn', T, async () => {
  const driver = new Claimer({ second: 'fix' });
  const r = await run(driver);
  assert.equal(driver.prompts.length, 2);
  assert.ok(driver.prompts[1].includes(WRONG));
  assert.ok(driver.prompts[1].includes(FILE));
  assert.equal(r.end.type, 'stage.completed');
  assert.equal(r.status, 'completed');
  assert.equal(r.corrected?.passed, true);
  assert.equal(r.corrected?.stageId, r.end.payload.stageId);
  assert.match(String(r.corrected?.reason), /report|claim/i);
  assert.equal(r.trimmed, undefined);
  assert.ok(r.idx('stage.corrected') < r.idx('stage.completed'));
  assert.equal((r.end.payload.usage as { turns: number }).turns, 2);
});

test('report correction: the same report error after the turn fails the stage with no second correction', T, async () => {
  const driver = new Claimer({ second: 'keep' });
  const r = await run(driver);
  assert.equal(driver.prompts.length, 2);
  assert.equal(r.end.type, 'stage.failed');
  assert.match(String(r.end.payload.error), /^report claims tests in files that were not written:/);
  assert.equal(r.corrected?.passed, false);
  assert.ok(r.idx('stage.corrected') < r.idx('stage.failed'));
});

test('report correction: a correction turn that does not succeed fails the stage with the agent error', T, async () => {
  const driver = new Claimer({ second: 'error' });
  const r = await run(driver);
  assert.equal(driver.prompts.length, 2);
  assert.equal(r.end.type, 'stage.failed');
  assert.match(String(r.end.payload.error), /correction turn crashed/);
  assert.equal(r.corrected?.passed, false);
});

test('report correction: report fix and trim share one turn and record both events', T, async () => {
  const driver = new Claimer({ second: 'fix', factor: 1.225 });
  const r = await run(driver);
  assert.equal(driver.prompts.length, 2);
  assert.ok(driver.prompts[1].includes(WRONG));
  assert.ok(driver.prompts[1].includes(FILE));
  assert.match(driver.prompts[1], /Reduce it to at most \d+ lines/);
  assert.equal(r.end.type, 'stage.completed');
  assert.equal(r.corrected?.passed, true);
  assert.equal(r.trimmed?.passed, true);
  assert.ok(r.idx('stage.trimmed') < r.idx('stage.completed'));
  assert.ok(r.idx('stage.corrected') < r.idx('stage.completed'));
});

test('report correction: too far over budget for a trim gets no correction turn either', T, async () => {
  const driver = new Claimer({ second: 'fix', factor: 1.6 });
  const r = await run(driver);
  assert.equal(driver.prompts.length, 1);
  assert.equal(r.end.type, 'stage.failed');
  assert.equal(r.corrected, undefined);
});

test('report correction: tests that pass before implementation get no correction turn', T, async () => {
  const driver = new Claimer({ second: 'fix', passingFirst: true });
  const r = await run(driver);
  assert.equal(driver.prompts.length, 1);
  assert.equal(r.end.type, 'stage.failed');
  assert.equal(r.corrected, undefined);
});

test('report correction: a budget-only failure keeps the plain trim turn and no stage.corrected', T, async () => {
  const driver = new Claimer({ second: 'fix', claimWrong: false, factor: 1.3 });
  const r = await run(driver);
  assert.equal(driver.prompts.length, 2);
  assert.match(driver.prompts[1], /Reduce it to at most \d+ lines/);
  assert.ok(!driver.prompts[1].includes(WRONG));
  assert.equal(r.trimmed?.passed, true);
  assert.equal(r.corrected, undefined);
  assert.equal(r.end.type, 'stage.completed');
});
