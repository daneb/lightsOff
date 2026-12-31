import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FactoryConfig } from '../src/core/config.ts';
import { Ledger } from '../src/core/ledger.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest } from '../src/drivers/types.ts';
import type { Mutants } from '../src/benchmark/mutation.ts';
import { runTask, type TaskInput, type TaskOptions } from '../src/benchmark/round.ts';

const T = { timeout: 180_000 };
const SLUGIFY = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nOut of scope: transliteration.';
const ORIGINAL = 'node --test test/capitalize.test.js';
const HIDDEN = 'node --test test/hidden.test.js';
const hiddenTest = (expected: string) => `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { slugify } from '../src/index.js';\ntest('hidden', () => { assert.equal(slugify('Hello World'), '${expected}'); });\n`;

function task(overrides: Partial<TaskInput> = {}, expected = 'hello-world') {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-round-'));
  const location = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), location], { stdio: 'ignore' });
  const dir = join(base, 'task');
  mkdirSync(dir);
  const added: string[] = [];
  const input: TaskInput = {
    id: 't1', title: 'slugify', request: SLUGIFY, repo: { name: 'textkit', location, testCommand: 'npm test' },
    originalTests: ORIGINAL, hiddenTests: HIDDEN,
    addTests: (d: string) => { added.push(d); writeFileSync(join(d, 'test/hidden.test.js'), hiddenTest(expected)); writeFileSync(join(d, 'ADDED'), ''); },
    ...overrides,
  };
  const opts: TaskOptions = { dir, driver: 'mock', driverOverrides: { mock: new MockDriver(0) }, timeoutMs: 100_000 };
  return { input, opts, dir, added };
}

test('AC1/AC7/AC8: a completed slugify run whose tests pass is judged passed and persisted', T, async () => {
  const { input, opts, dir, added } = task();
  const record = await runTask(input, opts);
  assert.deepEqual([record.outcome, record.detail], ['passed', '']);
  assert.deepEqual(added, [join(dir, 'judged')]);
  assert.ok(existsSync(join(dir, 'judged', 'src/slugify.js')), 'the judged copy holds the finished code');
  assert.ok(record.testOutput.startsWith(`$ ${ORIGINAL}\n`), record.testOutput);
  assert.ok(record.testOutput.indexOf(`$ ${HIDDEN}\n`) > record.testOutput.indexOf(`$ ${ORIGINAL}\n`), record.testOutput);
  assert.deepEqual([record.task, record.repo, record.home], ['t1', 'textkit', join(dir, 'factory')]);
  assert.equal(typeof record.runId, 'string');
  assert.equal(typeof record.branch, 'string');
  assert.equal(record.traceable, true);
  assert.equal(record.falseAlarms, 0);
  assert.deepEqual(record.models, ['mock']);
  assert.ok(record.costUsd >= 0 && record.seconds >= 0 && record.minutes >= 0);
  assert.deepEqual([record.mutants, record.mutationError], [null, null]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')), record);
  const judged = new Ledger(join(dir, 'factory', 'ledger.db')).stream('benchmark:t1').filter((e) => e.type === 'benchmark.judged');
  assert.equal(judged.length, 1);
  assert.deepEqual(judged[0].payload, JSON.parse(JSON.stringify(record)));
});

test('AC1: a completed run whose hidden test fails is a false-done', T, async () => {
  const { input, opts } = task({}, 'not-a-slug');
  const record = await runTask(input, opts);
  assert.deepEqual([record.outcome, record.detail], ['false-done', 'a hidden test fails']);
});

test('AC1: when original and hidden tests both fail, detail names both in order', T, async () => {
  const { input, opts } = task({ originalTests: 'exit 3' }, 'not-a-slug');
  const record = await runTask(input, opts);
  assert.deepEqual([record.outcome, record.detail], ['false-done', 'an original test fails, a hidden test fails']);
  assert.ok(record.testOutput.startsWith('$ exit 3\n'), record.testOutput);
});

test('AC1: when install fails in the judged copy, no test command runs', T, async () => {
  const { input, opts } = task();
  input.repo.installCommand = 'test ! -f ADDED';
  const record = await runTask(input, opts);
  assert.deepEqual([record.outcome, record.detail], ['false-done', 'the dependencies no longer install, an original test fails, a hidden test fails']);
  assert.ok(record.testOutput.startsWith('$ test ! -f ADDED\n'), record.testOutput);
  assert.ok(!record.testOutput.includes(`$ ${ORIGINAL}`), record.testOutput);
});

test('AC2/AC3: a run that needs a person runs no tests and has no run', T, async () => {
  const { input, opts, added } = task({ request: 'Make it better', title: 'better' });
  const record = await runTask(input, opts);
  assert.equal(record.outcome, 'needed-a-person');
  assert.ok(record.detail.length > 0);
  assert.deepEqual([record.runId, record.branch, record.traceable, record.testOutput, record.mutants], [null, null, null, '', null]);
  assert.deepEqual(added, []);
});

test('AC4: mutate gets a separate copy without added tests, the branch diff and the config', T, async () => {
  const { input, opts, dir, added } = task();
  const calls: { dir: string; diff: string; config: FactoryConfig; hasAdded: boolean; hasCode: boolean }[] = [];
  opts.mutate = async (d: string, diff: string, config: FactoryConfig) => {
    calls.push({ dir: d, diff, config, hasAdded: existsSync(join(d, 'ADDED')), hasCode: existsSync(join(d, 'src/slugify.js')) });
    return { caught: 3, total: 4 } satisfies Mutants;
  };
  const record = await runTask(input, opts);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].dir, calls[0].hasAdded, calls[0].hasCode], [join(dir, 'mutated'), false, true]);
  assert.match(calls[0].diff, /\+\+\+ b\/src\/slugify\.js/);
  assert.match(calls[0].diff, /@@ -0,0 \+1(,\d+)? @@/);
  assert.doesNotMatch(calls[0].diff, /^ /m, 'no context lines');
  assert.equal(typeof calls[0].config.budgets.testRunTimeoutMs, 'number');
  assert.deepEqual(added, [join(dir, 'judged')]);
  assert.deepEqual([record.outcome, record.mutants, record.mutationError], ['passed', { caught: 3, total: 4 }, null]);
});

test('AC5: a mutate callback that rejects leaves the outcome and records the error', T, async () => {
  const { input, opts } = task();
  opts.mutate = async (_dir, _diff, { home }) => { renameSync(join(home, 'blobs'), join(home, 'gone')); throw new Error('stryker exploded'); };
  const record = await runTask(input, opts);
  assert.deepEqual([record.outcome, record.detail, record.mutants, record.mutationError], ['passed', '', null, 'stryker exploded']);
  assert.equal(record.traceable, false, 'the texts the agents were given are gone');
});

test('an original test that fails is enough for a false-done', T, async () => {
  const { input, opts } = task({ originalTests: 'exit 3' });
  const record = await runTask(input, opts);
  assert.deepEqual([record.outcome, record.detail], ['false-done', 'an original test fails']);
});

/** The mock agents, at a quarter dollar a turn. The developer does something more. */
class PaidAgents extends MockDriver {
  turns = 0;
  readonly #more: (cwd: string) => void;
  constructor(more: (cwd: string) => void = () => {}) { super(0); this.#more = more; }
  override async run(req: DriverRequest) {
    this.turns++;
    const result = await super.run(req);
    if (req.contract.role === 'developer') this.#more(req.cwd);
    return { ...result, usage: { ...result.usage, costUsd: 0.25 } };
  }
}

/** The mock agents; during the auditor turn a second ledger appends a `run.integrated` that names no branch. */
class BranchlessAgents extends MockDriver {
  readonly #ledgerPath: string;
  constructor(ledgerPath: string) { super(0); this.#ledgerPath = ledgerPath; }
  override async run(req: DriverRequest) {
    const result = await super.run(req);
    if (req.contract.role === 'auditor') {
      const ledger = new Ledger(this.#ledgerPath);
      const real = ledger.streamPrefix('run:').findLast((e) => e.type === 'run.integrated');
      if (real) ledger.append({ stream: real.stream, type: 'run.integrated', actor: 'test', payload: { mirror: (real.payload as { mirror?: string }).mirror } });
      ledger.close();
    }
    return result;
  }
}

function branchless() {
  const t = task();
  t.opts.driverOverrides = { mock: new BranchlessAgents(join(t.dir, 'factory', 'ledger.db')) };
  const calls: string[] = [];
  t.opts.mutate = async (d: string) => { calls.push(d); return { caught: 1, total: 1 }; };
  return { ...t, calls };
}

test('AC2: a run that completed without a branch is a false-done with no tests, copy or mutation, and is persisted', T, async () => {
  const { input, opts, dir, added, calls } = branchless();
  const record = await runTask(input, opts);
  assert.deepEqual([record.outcome, record.detail], ['false-done', 'the run completed without a branch']);
  assert.equal(record.branch, null);
  assert.equal(record.testOutput, '');
  assert.equal(typeof record.runId, 'string');
  assert.deepEqual(added, []);
  assert.ok(!existsSync(join(dir, 'judged')));
  assert.deepEqual(calls, []);
  assert.deepEqual([record.mutants, record.mutationError], [null, null]);
  const ledger = new Ledger(join(dir, 'factory', 'ledger.db'));
  const integrated = ledger.stream(`run:${record.runId}`).filter((e) => e.type === 'run.integrated');
  assert.ok(integrated.length >= 2, `run.integrated events: ${integrated.length}`);
  assert.equal(((integrated.at(-1)!.payload as { branches?: string[] }).branches ?? []).length, 0);
  assert.ok(((integrated[0].payload as { branches?: string[] }).branches ?? []).length > 0);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')), record);
  const judged = ledger.stream('benchmark:t1').filter((e) => e.type === 'benchmark.judged');
  assert.equal(judged.length, 1);
  assert.deepEqual(judged[0].payload, JSON.parse(JSON.stringify(record)));
});

test('adds up every turn, the supervisor\'s too, and a changed ledger is not traceable', T, async () => {
  const { input, opts } = task();
  const agents = new PaidAgents();
  opts.driverOverrides = { mock: agents };
  opts.mutate = async (_dir, _diff, config) => {
    const db = new DatabaseSync(join(config.home, 'ledger.db'));
    db.exec("DROP TRIGGER events_no_update; UPDATE events SET payload = '{\"tampered\":true}' WHERE seq = 1;");
    db.close();
    return null;
  };
  const record = await runTask(input, opts);
  assert.ok(agents.turns > 5);
  assert.deepEqual([record.outcome, record.costUsd, record.traceable], ['passed', agents.turns * 0.25, false]);
});

test('counts the tripwires that went off', T, async () => {
  const { input, opts } = task({ request: `${SLUGIFY}\n[simulate-breakout]` });
  const record = await runTask(input, opts);
  assert.equal(record.outcome, 'failed');
  assert.ok(record.falseAlarms > 0);
});

test('never copies a branch that has a symbolic link', T, async () => {
  const { input, opts, dir } = task();
  opts.driverOverrides = { mock: new PaidAgents((cwd) => symlinkSync('/tmp', join(cwd, 'src/link'))) };
  await assert.rejects(runTask(input, opts), /symbolic link/);
  assert.ok(!existsSync(join(dir, 'judged')));
});

test('says when the dependencies do not install in the copy that is measured', T, async () => {
  const { input, opts } = task();
  input.repo.installCommand = 'case "$PWD" in */mutated) echo no network; exit 1;; esac';
  opts.mutate = async () => ({ caught: 1, total: 1 });
  const record = await runTask(input, opts);
  assert.deepEqual([record.outcome, record.mutants], ['passed', null]);
  assert.match(record.mutationError!, /did not install[^]*no network/);
});
