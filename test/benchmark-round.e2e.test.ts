import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FactoryConfig } from '../src/core/config.ts';
import { Ledger } from '../src/core/ledger.ts';
import { MockDriver } from '../src/drivers/mock.ts';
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
  assert.ok(Array.isArray(record.models) && new Set(record.models).size === record.models.length);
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
  assert.equal(typeof calls[0].config.budgets.testRunTimeoutMs, 'number');
  assert.deepEqual(added, [join(dir, 'judged')]);
  assert.deepEqual([record.outcome, record.mutants, record.mutationError], ['passed', { caught: 3, total: 4 }, null]);
});

test('AC5: a mutate callback that rejects leaves the outcome and records the error', T, async () => {
  const { input, opts } = task();
  opts.mutate = async () => { throw new Error('stryker exploded'); };
  const record = await runTask(input, opts);
  assert.deepEqual([record.outcome, record.detail, record.mutants, record.mutationError], ['passed', '', null, 'stryker exploded']);
});
