import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyRed, testsRedGate, type RedContext } from '../src/safety/gates.ts';
import type { ExecResult } from '../src/sandbox/exec.ts';

// Runner output shapes below are taken from Node 26's `node --test`.
const CWD = '/work/run/s1';
const rc: RedContext = { cwd: CWD, testFiles: ['test/slugify.test.js'], claimedFiles: ['test/slugify.test.js'], implGlobs: ['src/**'], testGlobs: ['test/**', '**/*.test.*'] };
const res = (code: number | null, stdout: string, extra: Partial<ExecResult> = {}): ExecResult => ({ code, stdout, stderr: '', timedOut: false, truncated: false, aborted: false, durationMs: 80, ...extra });
const GREEN = res(0, 'ℹ tests 3\nℹ pass 3\nℹ fail 0');
const tail = (body: string) => `${body}\n\n✖ failing tests:\n\ntest at test/slugify.test.js:1:1\n✖ test/slugify.test.js (83ms)\n  'test failed'`;

test('red: an assertion failure in the new test counts', () => {
  const run = res(1, `\u001b[31m✖ failing tests:\u001b[39m\n\ntest at test/slugify.test.js:4:1\n✖ lowercases (0.7ms)\n  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n  '' !== 'x'`);
  const g = testsRedGate(run, GREEN, rc);
  assert.equal(g.passed, true, g.detail);
  assert.equal(g.evidence?.cause, 'assertion');
});

test('red: a missing module inside the developer write scope counts as not implemented yet', () => {
  const run = res(1, tail(`Error [ERR_MODULE_NOT_FOUND]: Cannot find module '${CWD}/src/slugify.js' imported from ${CWD}/test/slugify.test.js\n  code: 'ERR_MODULE_NOT_FOUND',\n  url: 'file://${CWD}/src/slugify.js'`));
  const g = testsRedGate(run, GREEN, rc);
  assert.equal(g.passed, true, g.detail);
  assert.equal(g.evidence?.cause, 'missing-implementation');
});

test('red: a missing named export (ESM SyntaxError) still counts', () => {
  const run = res(1, tail("SyntaxError: The requested module '../src/index.js' does not provide an export named 'slugify'"));
  const g = testsRedGate(run, GREEN, rc);
  assert.equal(g.passed, true, g.detail);
  assert.equal(g.evidence?.cause, 'missing-implementation');
});

test('red: a JSON parse error from unimplemented behaviour is not mistaken for broken tests', () => {
  const v = classifyRed(tail('SyntaxError: "undefined" is not valid JSON'), rc);
  assert.equal(v.ok, true);
});

for (const [name, body, expect] of [
  ['a syntax error in the test', "SyntaxError: Unexpected token ';'", /don't parse/],
  ['a missing package', "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'vitest' imported from /work/run/s1/test/slugify.test.js", /package "vitest"/],
  ['a missing test fixture', `Error: Cannot find module '${CWD}/test/fixtures/data.json'`, /test file or fixture/],
  ['a missing module outside the write scope', `Error: Cannot find module '${CWD}/config/secret.js'`, /outside the developer's write scope/],
] as const) {
  test(`red: ${name} does not count`, () => {
    const g = testsRedGate(res(1, tail(body)), GREEN, rc);
    assert.equal(g.passed, false);
    assert.match(g.detail, expect);
  });
}

test('red: no tests discovered does not count', () => {
  const g = testsRedGate(res(1, 'ℹ tests 0\nℹ pass 0\nℹ fail 0\ntest/slugify.test.js'), GREEN, rc);
  assert.equal(g.passed, false);
  assert.match(g.detail, /no tests/);
});

test('red: a failure that never mentions the new tests is not attributed to them', () => {
  const g = testsRedGate(res(1, '✖ failing tests:\n\ntest at test/other.test.js:3:1\n✖ unrelated'), GREEN, rc);
  assert.equal(g.passed, false);
  assert.match(g.detail, /can't be attributed/);
});

test('red: the control run (tests reverted) must be green', () => {
  const g = testsRedGate(res(1, tail('AssertionError')), res(1, 'ℹ fail 2'), rc);
  assert.equal(g.passed, false);
  assert.match(g.detail, /even without the new tests/);
});

test('red: passing tests, timeouts and unclaimed files fail', () => {
  assert.match(testsRedGate(GREEN, GREEN, rc).detail, /pass before implementation/);
  assert.match(testsRedGate(res(null, '', { timedOut: true }), GREEN, rc).detail, /timed out/);
  assert.match(testsRedGate(res(1, tail('AssertionError')), GREEN, { ...rc, claimedFiles: ['test/ghost.test.js'] }).detail, /not written/);
});

// Shapes taken from rustc 1.98 / cargo test output.
const rrc: RedContext = { ...rc, testFiles: ['tests/slugify.rs'], claimedFiles: ['tests/slugify.rs'], testGlobs: ['tests/**', '**/tests/**'] };
const rust = (body: string) => `${body}\n --> tests/slugify.rs:1:5\nerror: could not compile \`textkit\` (test "slugify") due to 1 previous error`;

test('red (rust): an unresolved import of the crate counts as not implemented yet', () => {
  const g = testsRedGate(res(101, rust('error[E0432]: unresolved import `textkit::slugify`\n  no `slugify` in the root')), GREEN, rrc);
  assert.equal(g.passed, true, g.detail);
  assert.equal(g.evidence?.cause, 'missing-implementation');
});

test('red (rust): a panic in the new test counts as an assertion', () => {
  const g = testsRedGate(res(101, "thread 'empty' panicked at tests/slugify.rs:3:14:\nassertion `left == right` failed\ntest result: FAILED. 0 passed; 1 failed"), GREEN, rrc);
  assert.equal(g.evidence?.cause, 'assertion');
});

test('red (rust): parse errors and unlinked crates do not count', () => {
  assert.match(testsRedGate(res(101, rust('error: expected expression, found `;`')), GREEN, rrc).detail, /don't parse/);
  assert.match(testsRedGate(res(101, rust('error[E0432]: unresolved import `regex`\n  ^^^^^ use of unresolved module or unlinked crate `regex`')), GREEN, rrc).detail, /crate "regex"/);
});

test('red: passing tests named after errors are not parse errors (lightsOff tests itself)', () => {
  const run = res(1, [
    '✔ red: a missing named export (ESM SyntaxError) still counts (0.07ms)',
    'ok 12 - rejects an IndentationError in a test file',
    tail("✖ new behaviour (0.4ms)\n  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n  1 !== 2"),
  ].join('\n'));
  const g = testsRedGate(run, GREEN, rc);
  assert.equal(g.passed, true, g.detail);
  assert.equal(g.evidence?.cause, 'assertion');
});

test('red: a real TypeScript syntax error is still rejected', () => {
  const run = res(1, tail('SyntaxError [ERR_INVALID_TYPESCRIPT_SYNTAX]: x  Expected a semicolon'));
  assert.equal(testsRedGate(run, GREEN, rc).passed, false);
});

test('red: a test run that times out says the new tests must fail fast', () => {
  const g = testsRedGate(res(null, '', { timedOut: true, durationMs: 300_000 }), GREEN, rc);
  assert.equal(g.passed, false);
  assert.match(g.detail, /timed out after 300s: new tests must fail fast/);
});
