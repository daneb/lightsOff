import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { PLAYBOOKS } from '../src/contracts/playbooks.ts';
import * as gates from '../src/safety/gates.ts';

const T = { timeout: 10_000 };
const mistakesCaughtGate = (...args: Parameters<typeof gates.mistakesCaughtGate>) => gates.mistakesCaughtGate(...args);
type Outcome = 'only-new-tests' | 'also-old-tests' | 'caught' | 'missed' | 'timed-out';
const r = (...outcomes: Outcome[]) => outcomes.map((outcome) => ({ outcome }));
const repo = { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test', lintCommand: 'npm run lint' };
const slice = { id: 'S1', title: 't', acceptanceCriteria: ['AC1'], sourcePaths: ['src/**'], testPaths: ['test/**'], estimatedLines: 10, dependsOn: [] };
const TODAY = ['schema', 'scope', 'protected-paths', 'tests-only', 'tests-red', 'diff-budget', 'secret-scan'];
const EXCEPTION = '- Exception: when the task says that the code already works, the tests MUST pass now. The factory then plants small mistakes in that code, and your tests must catch them: check exact results, boundaries and error cases, not just that something is returned.';
const PREVIOUS_TEST_ENGINEER = [
  'ROLE: Test Engineer. Phase: test-first (TDD red).',
  'Best practice:',
  "- Write the smallest set of tests that encode the slice's acceptance criteria. They MUST fail now, for the right reason (missing behaviour, not syntax errors in the test).",
  '- Arrange-Act-Assert; one behaviour per test; descriptive names that read as specifications; no logic or loops in tests.',
  '- Cover happy path, boundaries, error handling and regressions. Tests are deterministic: no real network, sleeps, or wall-clock without fakes.',
  '- If the repo has a static check (lint or typecheck), your test files must pass it apart from errors that only the missing implementation causes (e.g. an import or member that does not exist yet).',
  '- Red tests must FAIL FAST, never hang: give every new test a timeout (e.g. node:test `{ timeout: 10_000 }`) and close any server, timer or child process you start, so missing behaviour shows up as a failure in seconds.',
  "- Use the repository's existing test framework, layout and conventions. Only write inside your allowed test paths. NEVER modify production code.",
].join('\n');

// AC1
test('mistakes-caught fails with no results, naming the refused count', T, () => {
  const g = mistakesCaughtGate([], 3);
  assert.equal(g.gate, 'mistakes-caught');
  assert.equal(g.passed, false);
  assert.equal(g.detail, 'none of the 3 planned mistake(s) could be planted');
});

test('mistakes-caught with no results and refused omitted names 0 planned mistakes', T, () => {
  const g = mistakesCaughtGate([]);
  assert.equal(g.gate, 'mistakes-caught');
  assert.equal(g.passed, false);
  assert.equal(g.detail, 'none of the 0 planned mistake(s) could be planted');
});

test('mistakes-caught fails when missed and timed-out are the only outcomes', T, () => {
  const g = mistakesCaughtGate(r('missed', 'timed-out'), 0);
  assert.equal(g.gate, 'mistakes-caught');
  assert.equal(g.passed, false);
  assert.equal(g.detail, 'the new tests catch none of the 2 planted mistake(s)');
});

test('mistakes-caught fails when no caught mistake is one that today\'s tests miss', T, () => {
  const g = mistakesCaughtGate(r('also-old-tests', 'caught', 'missed'), 1);
  assert.equal(g.gate, 'mistakes-caught');
  assert.equal(g.passed, false);
  assert.equal(g.detail, "the new tests catch 2 of 3 planted mistake(s), but none that today's tests miss");
});

test('mistakes-caught passes when at least one outcome is only-new-tests', T, () => {
  const g = mistakesCaughtGate(r('only-new-tests', 'also-old-tests', 'missed', 'timed-out'), 2);
  assert.equal(g.gate, 'mistakes-caught');
  assert.equal(g.passed, true);
  assert.equal(g.detail, "the new tests catch 2 of 4 planted mistake(s), at least one of which today's tests miss");
});

test('mistakes-caught passes with a single only-new-tests outcome and refused omitted', T, () => {
  const g = mistakesCaughtGate(r('only-new-tests'));
  assert.equal(g.gate, 'mistakes-caught');
  assert.equal(g.passed, true);
  assert.equal(g.detail, "the new tests catch 1 of 1 planted mistake(s), at least one of which today's tests miss");
});

// AC2
test('mistakes-caught evidence counts every outcome separately', T, () => {
  const g = mistakesCaughtGate(r('only-new-tests', 'also-old-tests', 'caught', 'caught', 'missed', 'timed-out'), 2);
  assert.deepEqual(g.evidence, { planted: 6, refused: 2, onlyNewTests: 1, alsoOldTests: 1, caught: 2, missed: 1, timedOut: 1 });
});

test('mistakes-caught evidence is all zeros for no results and refused omitted', T, () => {
  const g = mistakesCaughtGate([]);
  assert.deepEqual(g.evidence, { planted: 0, refused: 0, onlyNewTests: 0, alsoOldTests: 0, caught: 0, missed: 0, timedOut: 0 });
});

test('mistakes-caught evidence on a failing gate still has the full counts', T, () => {
  const g = mistakesCaughtGate(r('missed', 'timed-out'), 1);
  assert.deepEqual(g.evidence, { planted: 2, refused: 1, onlyNewTests: 0, alsoOldTests: 0, caught: 0, missed: 1, timedOut: 1 });
});

// AC3
test('test-engineer with testsOnly true checks tests-green and mistakes-caught instead of tests-red', T, () => {
  const c = contractFor('test-engineer', { config: DEFAULT_CONFIG, testsOnly: true });
  assert.deepEqual(c.gates, ['schema', 'scope', 'protected-paths', 'tests-only', 'tests-green', 'mistakes-caught', 'diff-budget', 'secret-scan']);
});

// AC4
test('test-engineer without testsOnly keeps today\'s gates', T, () => {
  assert.deepEqual(contractFor('test-engineer', { config: DEFAULT_CONFIG }).gates, TODAY);
});

test('test-engineer with testsOnly false keeps today\'s gates', T, () => {
  assert.deepEqual(contractFor('test-engineer', { config: DEFAULT_CONFIG, testsOnly: false }).gates, TODAY);
});

test('testsOnly changes nothing in the test-engineer contract but the gates', T, () => {
  const { gates: _a, ...omitted } = contractFor('test-engineer', { config: DEFAULT_CONFIG, repo, slice });
  const { gates: _b, ...off } = contractFor('test-engineer', { config: DEFAULT_CONFIG, repo, slice, testsOnly: false });
  const { gates: _c, ...on } = contractFor('test-engineer', { config: DEFAULT_CONFIG, repo, slice, testsOnly: true });
  assert.deepEqual(off, omitted);
  assert.deepEqual(on, omitted);
});

// AC5
test('test-engineer playbook has the Exception line right after the must-fail line', T, () => {
  const lines = PLAYBOOKS['test-engineer'].split('\n');
  const i = lines.findIndex((l) => l.endsWith('not syntax errors in the test).'));
  assert.equal(lines[i + 1], EXCEPTION);
});

test('test-engineer playbook without the Exception line is the previous text', T, () => {
  assert.equal(PLAYBOOKS['test-engineer'].replace(`\n${EXCEPTION}`, ''), PREVIOUS_TEST_ENGINEER);
});

// AC6
test('no other playbook contains the Exception line', T, () => {
  const others = Object.entries(PLAYBOOKS).filter(([role]) => role !== 'test-engineer');
  assert.deepEqual(others.filter(([, text]) => text.includes('- Exception:')).map(([role]) => role), []);
});
