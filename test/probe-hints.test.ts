import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeHint } from '../src/agents/probe-hints.ts';

type P = Parameters<typeof probeHint>[0];
const probe = (p: Record<string, unknown>): P => ({ required: true, ...p }) as unknown as P;
const RERUN = /re-?run/i;

test('AC1: claude-code driver not installed hints to install Claude Code and re-run', () => {
  const hint = probeHint(probe({ id: 'driver', target: 'claude-code', ok: false, detail: 'spawn claude ENOENT' }));
  assert.ok(hint);
  assert.match(hint, /install/i);
  assert.match(hint, /claude code/i);
  assert.match(hint, RERUN);
});

test('AC1: claude-code "command not found" also gives the install hint', () => {
  const hint = probeHint(probe({ id: 'driver', target: 'claude-code', ok: false, detail: 'claude: command not found' }));
  assert.ok(hint);
  assert.match(hint, /install/i);
});

test('AC2: claude-code expired SSO hints to run claude, sign in and re-run (case-insensitive)', () => {
  const hint = probeHint(probe({ id: 'driver', target: 'claude-code', ok: false, detail: 'Session EXPIRED, please log in' }));
  assert.ok(hint);
  assert.match(hint, /`?claude`?/);
  assert.match(hint, /sign in|log in|login/i);
  assert.match(hint, /sso/i);
  assert.match(hint, RERUN);
});

test('AC2: claude-code 401 gives the sign-in hint', () => {
  const hint = probeHint(probe({ id: 'driver', target: 'claude-code', ok: false, detail: 'HTTP 401 Unauthenticated' }));
  assert.ok(hint);
  assert.match(hint, /sso/i);
});

test('AC3: copilot not installed names the Copilot CLI and never Claude Code', () => {
  const hint = probeHint(probe({ id: 'driver', target: 'copilot', ok: false, detail: 'copilot not installed' }));
  assert.ok(hint);
  assert.match(hint, /install/i);
  assert.match(hint, /copilot/i);
  assert.match(hint, RERUN);
  assert.doesNotMatch(hint, /claude/i);
});

test('AC4: copilot not logged in hints gh auth login and never claude', () => {
  const hint = probeHint(probe({ id: 'driver', target: 'copilot', ok: false, detail: 'Not Logged In' }));
  assert.ok(hint);
  assert.match(hint, /gh auth login/);
  assert.match(hint, RERUN);
  assert.doesNotMatch(hint, /claude/i);
});

test('AC5: claude-code driver failure with unrecognised detail returns undefined', () => {
  assert.equal(probeHint(probe({ id: 'driver', target: 'claude-code', ok: false, detail: 'timed out after 30s' })), undefined);
});

test('AC5: copilot driver failure with unrecognised detail returns undefined', () => {
  assert.equal(probeHint(probe({ id: 'driver', target: 'copilot', ok: false, detail: 'unexpected output' })), undefined);
});

test('AC6: failed gh-cli probe hints gh auth login or PR opening none', () => {
  const hint = probeHint(probe({ id: 'gh-cli', target: 'github', ok: false, detail: 'whatever' }));
  assert.ok(hint);
  assert.match(hint, /gh auth login/);
  assert.match(hint, /none/i);
});

test('AC7: repo-access authentication failure hints credential helper or SSH key', () => {
  const hint = probeHint(probe({ id: 'repo-access', target: 'textkit', ok: false, detail: 'fatal: Authentication failed for https://github.com/x/y' }));
  assert.ok(hint);
  assert.match(hint, /credential helper/i);
  assert.match(hint, /ssh key/i);
});

test('AC7: repo-access permission denied (case-insensitive) gives the credential hint', () => {
  const hint = probeHint(probe({ id: 'repo-access', target: 'textkit', ok: false, detail: 'PERMISSION DENIED (publickey)' }));
  assert.ok(hint);
  assert.match(hint, /credential helper/i);
});

test('AC7: repo-access 403 gives the credential hint', () => {
  const hint = probeHint(probe({ id: 'repo-access', target: 'textkit', ok: false, detail: 'The requested URL returned error: 403' }));
  assert.ok(hint);
  assert.match(hint, /ssh key/i);
});

test('AC8: repo-access failure for another reason returns undefined', () => {
  assert.equal(probeHint(probe({ id: 'repo-access', target: 'textkit', ok: false, detail: 'fatal: not a git repository' })), undefined);
});

test('AC9: passing driver probe whose detail says expired/not found returns undefined', () => {
  assert.equal(probeHint(probe({ id: 'driver', target: 'claude-code', ok: true, detail: 'token expired; not found' })), undefined);
});

test('AC9: passing gh-cli probe returns undefined', () => {
  assert.equal(probeHint(probe({ id: 'gh-cli', target: 'github', ok: true, detail: 'logged in' })), undefined);
});

test('AC10: failed baseline-tests probe returns undefined', () => {
  assert.equal(probeHint(probe({ id: 'baseline-tests', target: 'textkit', ok: false, detail: 'not found 401' })), undefined);
});

test('AC10: failed unknown probe id returns undefined', () => {
  assert.equal(probeHint(probe({ id: 'something-else', target: 'x', ok: false, detail: 'expired' })), undefined);
});

test('AC11: gh-cli with empty detail still returns the gh-cli hint', () => {
  const hint = probeHint(probe({ id: 'gh-cli', target: 'github', ok: false, detail: '' }));
  assert.ok(hint);
  assert.match(hint, /gh auth login/);
});

test('AC11: gh-cli with missing detail returns the gh-cli hint', () => {
  const hint = probeHint(probe({ id: 'gh-cli', target: 'github', ok: false }));
  assert.ok(hint);
  assert.match(hint, /gh auth login/);
});

test('AC11: driver with missing detail returns undefined without throwing', () => {
  assert.equal(probeHint(probe({ id: 'driver', target: 'claude-code', ok: false })), undefined);
});

test('AC11: repo-access with empty detail returns undefined', () => {
  assert.equal(probeHint(probe({ id: 'repo-access', target: 'textkit', ok: false, detail: '' })), undefined);
});

test('AC12: repeated calls give the same result and do not mutate a frozen input', () => {
  const input = Object.freeze(probe({ id: 'driver', target: 'claude-code', ok: false, detail: 'not logged in' }));
  const snapshot = structuredClone(input);
  const first = probeHint(input);
  const second = probeHint(input);
  assert.ok(first);
  assert.equal(second, first);
  assert.deepEqual(input, snapshot);
});

test('hints are single-line strings', () => {
  const hint = probeHint(probe({ id: 'gh-cli', target: 'github', ok: false, detail: 'x' }));
  assert.ok(hint);
  assert.doesNotMatch(hint, /\n/);
});
