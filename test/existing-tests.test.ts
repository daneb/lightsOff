import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existingTestsGate, keepsExistingTests } from '../src/agents/existing-tests.ts';

const GLOBS = ['test/**', 'tests/**'];
const patch = (path: string, body: string, from = `a/${path}`) => `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- ${from}\n+++ b/${path}\n@@ -1,2 +1,2 @@\n${body}\n`;

test('finds the rule in the ways specs word it', () => {
  for (const c of [
    "Don't change existing tests.", 'Do not modify or remove existing tests', 'Never edit an existing test.', 'Add the command without changing existing tests.',
    'Existing tests pass unchanged.', 'No new dependency; existing tests pass unchanged; the functions are pure.',
    'Existing tests must still pass without being changed.', 'Existing tests must not be modified.', 'Existing tests stay as they are.',
  ]) assert.equal(keepsExistingTests(['No new dependency.', c]), true, c);
});

test('does not see the rule where there is none, or where it has an exception', () => {
  for (const c of [
    'Existing tests still pass.', 'Existing tests must keep passing.', 'Follow the existing tests in `test/a.test.ts`.', "Don't change the public functions.",
    'Other existing tests pass unchanged.', "Don't change existing tests except `test/a.test.ts`.", 'Keep the messages unchanged. Existing tests still pass.',
  ]) assert.equal(keepsExistingTests([c]), false, c);
  assert.equal(keepsExistingTests([]), false);
});

test('a changed or removed line of an existing test file fails the gate and names the file', () => {
  const g = existingTestsGate(patch('src/a.ts', '-old\n+new') + patch('tests/cli.rs', '-    assert_eq!(code, Some(0));\n+    assert_eq!(code, Some(1));'), GLOBS);
  assert.equal(g.gate, 'tests-unmodified');
  assert.equal(g.passed, false);
  assert.equal(g.detail, 'the constraints keep existing tests as they are, but these were changed: tests/cli.rs');
  assert.equal(existingTestsGate(patch('test/a.test.ts', '--- a comment'), GLOBS).passed, false);
});

test('added lines, new files, changed imports and other files pass the gate', () => {
  for (const p of [
    '', patch('test/a.test.ts', ' kept\n+added'), patch('test/new.test.ts', '+one\n+two', '/dev/null'), patch('src/a.ts', '-old\n+new'),
    patch('test/a.test.ts', "-import { a } from './a.ts';\n-\n+import { a, b } from './a.ts';"), patch('tests/cli.rs', '-use std::fs;\n+use std::{env, fs};'),
  ]) assert.equal(existingTestsGate(p, GLOBS).passed, true, p);
});
