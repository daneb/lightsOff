import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PLAYBOOKS, systemPromptFor } from '../src/contracts/playbooks.ts';
import type { Role } from '../src/contracts/contract.ts';

const DEV_LINE = '- followUps become public issues. List only a defect or a missing piece of code that you found and nobody has planned. Leave out docs, later slices, non-goals, checks for a person to run and remarks about this change; an empty list is normal.';
const REV_LINE = '- Minor findings become public issues: use minor only when someone should change something later. If no change is needed, use nit or leave the finding out.';

const count = (text: string, needle: string): number => text.split(needle).length - 1;

const countsFor = (role: Role): [number, number] => {
  const prompt = systemPromptFor(role, 'any contract summary');
  return [count(prompt, DEV_LINE), count(prompt, REV_LINE)];
};

test('developer playbook keeps its seven lines and ends with the follow-up guidance once', { timeout: 10_000 }, () => {
  assert.deepEqual(PLAYBOOKS.developer.split('\n'), [
    'ROLE: Developer. Phase: implementation (TDD green + refactor).',
    'Best practice:',
    '- Make the failing tests pass with the minimal, clean change. Then refactor for clarity without changing behaviour.',
    '- Keep the diff small and focused: no drive-by refactors, reformatting, renames or unrelated changes. Stay within your write paths and the change budget.',
    "- Follow the repo's style, patterns and module boundaries. Small, cohesive functions; meaningful names; explicit error handling; no dead code or debug output.",
    '- NEVER modify tests to make them pass. If a test seems wrong, explain in concerns.',
    '- No new dependencies unless the design allows it. No secrets, no network calls, no telemetry beacons.',
    DEV_LINE,
  ]);
  assert.equal(count(PLAYBOOKS.developer, DEV_LINE), 1);
});

test('reviewer playbook keeps its five lines and ends with the minor-finding guidance once', { timeout: 10_000 }, () => {
  assert.deepEqual(PLAYBOOKS.reviewer.split('\n'), [
    'ROLE: Code Reviewer. Phase: review.',
    'Best practice (Google engineering practices):',
    '- First check the change satisfies the acceptance criteria and follows the design. Then correctness, edge cases, error handling, readability, naming, duplication, complexity, test quality.',
    '- Every finding is specific (file and line), actionable, and graded: blocker | major | minor | nit.',
    '- Approve when the change definitely improves code health and is safe, even if not perfect. Request changes only for blocker/major issues.',
    REV_LINE,
  ]);
  assert.equal(count(PLAYBOOKS.reviewer, REV_LINE), 1);
});

test('system prompts carry each new line only for its own role', { timeout: 10_000 }, () => {
  const roles = Object.keys(PLAYBOOKS) as Role[];
  const actual = Object.fromEntries(roles.map((role) => [role, countsFor(role)]));
  const expected = Object.fromEntries(roles.map((role) => [role, [0, 0]]));
  assert.deepEqual(actual, { ...expected, developer: [1, 0], reviewer: [0, 1] });
  assert.deepEqual(roles.toSorted(), [
    'analyst', 'architect', 'auditor', 'developer', 'mistake-planner', 'reviewer',
    'security', 'spec-writer', 'supervisor', 'test-engineer', 'triager',
  ]);
});
