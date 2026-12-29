import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { contractFor, ROLES } from '../src/contracts/roles.ts';
import * as schemas from '../src/contracts/schemas.ts';
import { PLAYBOOKS } from '../src/contracts/playbooks.ts';

const mistake = { file: 'src/a.ts', original: 'a > b', replacement: 'a >= b', breaks: 'AC1 boundary' };
const parse = (value: unknown) => schemas.MistakePlan.safeParse(value).success;

test('mistake-planner contract reads only, like the reviewer', { timeout: 10_000 }, () => {
  const contract = contractFor('mistake-planner', { config: DEFAULT_CONFIG });
  const reviewer = contractFor('reviewer', { config: DEFAULT_CONFIG });
  assert.equal(contract.role, 'mistake-planner');
  assert.equal(contract.purpose, 'Plan small mistakes in the code that new tests must catch.');
  assert.deepEqual(contract.tools.allow, ['read', 'search']);
  assert.deepEqual(contract.fs, { read: ['**'], write: [] });
  assert.deepEqual(contract.shell, []);
  assert.equal(contract.network, 'driver-only');
  assert.equal(contract.budgets.maxChangedLines, 0);
  assert.equal(contract.budgets.maxFiles, 0);
  assert.deepEqual(contract.inputs, ['slice', 'spec', 'repo-profile']);
  assert.equal(contract.output, 'MistakePlan');
  assert.deepEqual(contract.gates, ['schema', 'scope']);
  assert.deepEqual(contract.tripwires, reviewer.tripwires);
});

test('mistake-planner is not one of the pipeline ROLES', { timeout: 10_000 }, () => {
  assert.equal(ROLES.includes('mistake-planner'), false);
});

test('MistakePlan accepts a single mistake', { timeout: 10_000 }, () => {
  assert.equal(parse({ mistakes: [mistake] }), true);
});

test('MistakePlan accepts eight mistakes', { timeout: 10_000 }, () => {
  assert.equal(parse({ mistakes: Array(8).fill(mistake) }), true);
});

test('MistakePlan accepts an empty replacement that removes text', { timeout: 10_000 }, () => {
  assert.equal(parse({ mistakes: [{ ...mistake, replacement: '' }] }), true);
});

test('MistakePlan rejects a plan with no mistakes', { timeout: 10_000 }, () => {
  assert.equal(parse({ mistakes: [] }), false);
});

test('MistakePlan rejects nine mistakes', { timeout: 10_000 }, () => {
  assert.equal(parse({ mistakes: Array(9).fill(mistake) }), false);
});

test('MistakePlan rejects an empty original', { timeout: 10_000 }, () => {
  assert.equal(parse({ mistakes: [{ ...mistake, original: '' }] }), false);
});

test('MistakePlan rejects an empty breaks', { timeout: 10_000 }, () => {
  assert.equal(parse({ mistakes: [{ ...mistake, breaks: '' }] }), false);
});

test('OUTPUT_SCHEMAS.MistakePlan is the exported MistakePlan schema', { timeout: 10_000 }, () => {
  assert.ok(schemas.MistakePlan);
  assert.equal(schemas.OUTPUT_SCHEMAS.MistakePlan, schemas.MistakePlan);
});

test('mistake-planner playbook starts with its role line', { timeout: 10_000 }, () => {
  assert.ok(PLAYBOOKS['mistake-planner'].startsWith('ROLE: Mistake Planner.'));
});

test('mistake-planner playbook says the test engineer never sees the mistakes', { timeout: 10_000 }, () => {
  assert.ok(PLAYBOOKS['mistake-planner'].includes('the test engineer never sees them'));
});

test('mistake-planner playbook says original must occur only once in the file', { timeout: 10_000 }, () => {
  assert.ok(PLAYBOOKS['mistake-planner'].includes('Copy `original` exactly, with enough of its surroundings to occur only once in the file.'));
});

test('mistake-planner playbook forbids harmful code in a mistake', { timeout: 10_000 }, () => {
  assert.ok(PLAYBOOKS['mistake-planner'].includes('NEVER add code that deletes files, runs programs, uses the network or reads credentials.'));
});
