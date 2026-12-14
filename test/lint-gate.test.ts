import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lintFiles, lintGate } from '../src/safety/gates.ts';

const tracked = ['src/a.ts', 'src/ab.ts', 'test/a.test.ts', 'test/resume.test.ts'];
const run = (stdout: string, code = 2) => ({ code, stdout, stderr: '', durationMs: 5, timedOut: false, truncated: false, aborted: false });

test('lintFiles finds tsc, colon-style and header-line locations, and only tracked files', () => {
  assert.deepEqual(lintFiles('test/resume.test.ts(18,55): error TS2783: x', tracked), ['test/resume.test.ts']);
  assert.deepEqual(lintFiles('src/ab.ts:3:4 lint/style', tracked), ['src/ab.ts']);
  assert.deepEqual(lintFiles('/home/u/repo/src/a.ts\n  3:4  error  no-unused-vars', tracked), ['src/a.ts']);
  assert.deepEqual(lintFiles('\x1b[31mtest/a.test.ts\x1b[0m(1,1): error', tracked), ['test/a.test.ts']);
  assert.deepEqual(lintFiles('error in lib/other.ts(1,1)', tracked), []);
});

test('lintGate marks a failure whose errors are all in test files', () => {
  const where = { tracked, testGlobs: ['test/**'] };
  const testsOnly = lintGate(run('test/resume.test.ts(18,55): error TS2783: x'), 'pnpm run typecheck', where);
  assert.equal(testsOnly.passed, false);
  assert.equal(testsOnly.evidence?.testFilesOnly, true);
  assert.match(testsOnly.detail, /errors only in test files \(test\/resume\.test\.ts\)/);
  const mixed = lintGate(run('test/a.test.ts(1,1): error\nsrc/a.ts(2,2): error'), 'pnpm run typecheck', where);
  assert.equal(mixed.evidence?.testFilesOnly, false);
  const unknown = lintGate(run('something broke'), 'pnpm run typecheck', where);
  assert.equal(unknown.evidence?.testFilesOnly, false, 'unattributable output is the developer\'s problem');
  assert.equal(lintGate(run('', 0), 'pnpm run typecheck', where).passed, true);
});
