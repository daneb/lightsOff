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
import type { DriverRequest } from '../src/drivers/types.ts';
import { runStream } from '../src/agents/pipeline.ts';

const FILE = 'test/slugify.test.js';
const PASSING = "import { test } from 'node:test';\ntest('trimmed away', () => {});\n";
type Trim = 'fit' | 'short' | 'break';

/** Pads the test engineer's file to `factor` × the line budget, then trims it as `trim` says. */
class Padder extends MockDriver {
  trims = 0;
  #first?: Awaited<ReturnType<MockDriver['run']>>;
  readonly factor: number; readonly trim: Trim; readonly passingFirst: boolean;
  constructor(factor: number, trim: Trim, passingFirst = false) { super(0); this.factor = factor; this.trim = trim; this.passingFirst = passingFirst; }
  override async run(req: DriverRequest) {
    if (req.contract.role !== 'test-engineer') return super.run(req);
    const file = join(req.cwd, FILE), budget = req.contract.budgets.maxChangedLines;
    if (req.hints?.trim) {
      this.trims++;
      const lines = readFileSync(file, 'utf8').split('\n');
      const kept = lines.filter((l) => !l.startsWith('// pad'));
      if (this.trim === 'fit') writeFileSync(file, kept.join('\n'));
      if (this.trim === 'short') writeFileSync(file, [...kept, ...lines.filter((l) => l.startsWith('// pad')).slice(0, budget + 3 - kept.length)].join('\n'));
      if (this.trim === 'break') writeFileSync(file, PASSING);
      return this.#first!;
    }
    this.#first = await super.run(req);
    if (this.passingFirst) writeFileSync(file, PASSING);
    const have = readFileSync(file, 'utf8').split('\n').length;
    for (let i = have; i < Math.ceil(budget * this.factor); i++) appendFileSync(file, `// pad ${i}\n`);
    return this.#first;
  }
}

async function run(driver: Padder) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-trim-')), repo = join(base, 'textkit');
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
  const events = factory.deps.ledger.stream(runStream(runId)) as unknown as { type: string; payload: Record<string, unknown> }[];
  return { status: factory.projector.state.runs[runId].status, trimmed: events.find((e) => e.type === 'stage.trimmed')?.payload };
}

const CASES: { name: string; driver: () => Padder; status: string; trims: number; passed?: boolean }[] = [
  { name: 'a trim that fits the budget lets the run continue', driver: () => new Padder(1.3, 'fit'), status: 'completed', trims: 1, passed: true },
  { name: 'a trim that is still over fails the stage', driver: () => new Padder(1.3, 'short'), status: 'failed', trims: 1, passed: false },
  { name: 'a trim that breaks the red tests fails: gates re-run', driver: () => new Padder(1.3, 'break'), status: 'failed', trims: 1, passed: false },
  { name: 'more than 1.5× over gets no trim turn', driver: () => new Padder(1.6, 'fit'), status: 'failed', trims: 0 },
  { name: 'a failing gate other than the budget gets no trim turn', driver: () => new Padder(1.3, 'fit', true), status: 'failed', trims: 0 },
];

for (const c of CASES) {
  test(`trim turn: ${c.name}`, { timeout: 180_000 }, async () => {
    const driver = c.driver();
    const { status, trimmed } = await run(driver);
    assert.equal(driver.trims, c.trims);
    assert.equal(status, c.status);
    assert.equal(trimmed?.passed, c.passed);
    if (trimmed) assert.ok((trimmed.before as { lines: number }).lines > (trimmed.after as { lines: number }).lines || driver.trim === 'break');
  });
}
