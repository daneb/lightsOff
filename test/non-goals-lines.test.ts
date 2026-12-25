import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blankNonGoals } from '../src/agents/supervisor.ts';
import type { Spec } from '../src/contracts/schemas.ts';

const T = { timeout: 10_000 };
const spec = (...nonGoals: string[]): Spec => ({
  title: 't', problem: 'p', goals: [], nonGoals,
  acceptanceCriteria: [{ id: 'AC1', scenario: 's', given: 'g', when: 'w', then: 't' }],
  constraints: [], assumptions: [], openQuestions: [],
});
const sp = (n: number) => ' '.repeat(n);

test('blankNonGoals blanks a whole non-goal line at the start of the text', T, () => {
  assert.equal(blankNonGoals('- Port\nkeep', spec('Port')), `${sp(6)}\nkeep`);
});

test('blankNonGoals blanks a whole non-goal line in the middle of the text', T, () => {
  assert.equal(blankNonGoals('a\n- Port\nb', spec('Port')), `a\n${sp(6)}\nb`);
});

test('blankNonGoals blanks a whole non-goal line at the end of the text', T, () => {
  assert.equal(blankNonGoals('a\n- Port', spec('Port')), `a\n${sp(6)}`);
});

test('blankNonGoals blanks a non-goal line that is the whole text', T, () => {
  assert.equal(blankNonGoals('- Port', spec('Port')), sp(6));
});

test('blankNonGoals blanks two adjacent whole non-goal lines', T, () => {
  assert.equal(blankNonGoals('a\n- Port\n- Port\nb', spec('Port')), `a\n${sp(6)}\n${sp(6)}\nb`);
});

test('blankNonGoals leaves a line that only starts with the non-goal unchanged', T, () => {
  assert.equal(blankNonGoals('- Port the login to src/auth.ts', spec('Port')), '- Port the login to src/auth.ts');
});

test('blankNonGoals leaves a longer line starting with a multi-word non-goal unchanged', T, () => {
  assert.equal(blankNonGoals('- Change the login tokens', spec('Change the login')), '- Change the login tokens');
});

test('blankNonGoals leaves an indented non-goal line unchanged', T, () => {
  assert.equal(blankNonGoals('  - Port', spec('Port')), '  - Port');
});

test('blankNonGoals leaves a line with text before the non-goal unchanged', T, () => {
  assert.equal(blankNonGoals('x - Port', spec('Port')), 'x - Port');
});

test('blankNonGoals blanks only the whole line in a mixed text', T, () => {
  assert.equal(blankNonGoals('- Port\n- Port the login to src/auth.ts', spec('Port')), `${sp(6)}\n- Port the login to src/auth.ts`);
});

test('blankNonGoals blanks a regex-special non-goal line literally', T, () => {
  assert.equal(blankNonGoals('a\n- src/*.ts (all)\nb', spec('src/*.ts (all)')), `a\n${sp(16)}\nb`);
});

test('blankNonGoals does not treat regex-special non-goal characters as a pattern', T, () => {
  assert.equal(blankNonGoals('- srcX.ts (all)', spec('src/*.ts (all)')), '- srcX.ts (all)');
});

test('blankNonGoals leaves a longer line starting with a regex-special non-goal unchanged', T, () => {
  assert.equal(blankNonGoals('- src/*.ts (all) more', spec('src/*.ts (all)')), '- src/*.ts (all) more');
});

test('blankNonGoals blanks a multi-line non-goal span including its line feed', T, () => {
  assert.equal(blankNonGoals('a\n- first\nsecond\nb', spec('first\nsecond')), `a\n${sp(14)}\nb`);
});

test('blankNonGoals leaves a multi-line non-goal whose last line continues unchanged', T, () => {
  assert.equal(blankNonGoals('a\n- first\nsecond more', spec('first\nsecond')), 'a\n- first\nsecond more');
});

test('blankNonGoals blanks only the rendered section when it is present', T, () => {
  const section = '## Non-goals\n- Port the login';
  const text = `intro\n${section}\n\n- Port the login\n`;
  assert.equal(blankNonGoals(text, spec('Port the login')), `intro\n${sp(section.length)}\n\n- Port the login\n`);
});

test('blankNonGoals returns the text unchanged without a spec', T, () => {
  assert.equal(blankNonGoals('a\n- Port\nb'), 'a\n- Port\nb');
});
