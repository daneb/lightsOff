import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lintTask } from '../src/agents/pipeline.ts';

test('lintTask names the failing check, the test command, and forbids turning rules off', { timeout: 10_000 }, () => {
  assert.equal(
    lintTask('factory-run lint', 'factory-run test'),
    "`factory-run lint` fails on your change. Its output is in the review feedback. Fix only the errors in the files you may change, " +
      "and don't change what the code does. Fix the code itself: don't turn a rule off. Run `factory-run lint` and `factory-run test` again to confirm.",
  );
});

test('lintTask without a test command only asks to rerun the check', { timeout: 10_000 }, () => {
  assert.match(lintTask('factory-run lint'), /Run `factory-run lint` again to confirm\.$/);
});
