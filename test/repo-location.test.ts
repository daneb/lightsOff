import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkRepoLocation } from '../src/agents/repo-location.ts';

const T = { timeout: 10_000 };

function errorOf(raw: string): string {
  const r = checkRepoLocation(raw);
  assert.equal(r.ok, false, `expected ${raw} to be rejected`);
  return r.ok ? '' : r.error;
}

function locationOf(raw: string): string {
  const r = checkRepoLocation(raw);
  assert.equal(r.ok, true, `expected ${raw} to be accepted: ${r.ok ? '' : r.error}`);
  return r.ok ? r.location : '';
}

const NAMESPACE = /not a repository|account or organisation/i;

test('AC1: an https github.com namespace is rejected with guidance', T, () => {
  const e = errorOf('https://github.com/daneb');
  assert.match(e, /daneb/);
  assert.match(e, /github\.com/);
  assert.match(e, NAMESPACE);
  assert.ok(e.includes('https://github.com/daneb/<repo>'), e);
  assert.ok(e.includes('gh repo list daneb'), e);
});

test('AC2: a scheme-less github.com namespace is rejected', T, () => {
  const e = errorOf('github.com/daneb');
  assert.match(e, /daneb/);
  assert.match(e, NAMESPACE);
  assert.ok(e.includes('gh repo list daneb'), e);
});

test('AC2: an scp-style github.com namespace is rejected', T, () => {
  const e = errorOf('git@github.com:daneb');
  assert.match(e, /daneb/);
  assert.match(e, NAMESPACE);
  assert.ok(e.includes('gh repo list daneb'), e);
});

test('AC2: an ssh:// github.com namespace is rejected', T, () => {
  const e = errorOf('ssh://git@github.com/daneb');
  assert.match(e, /daneb/);
  assert.match(e, NAMESPACE);
  assert.ok(e.includes('gh repo list daneb'), e);
});

test('AC3: a namespace with trailing slash and surrounding whitespace is rejected', T, () => {
  const e = errorOf('  https://github.com/daneb/  ');
  assert.match(e, /daneb/);
  assert.match(e, NAMESPACE);
  assert.ok(e.includes('gh repo list daneb'), e);
});

test('AC4: a gitlab.com namespace is rejected without a gh suggestion', T, () => {
  const e = errorOf('https://gitlab.com/somegroup');
  assert.match(e, /somegroup/);
  assert.match(e, /gitlab\.com/);
  assert.match(e, /account or organisation/i);
  assert.match(e, /not a repository|rather than a repository/i);
  assert.ok(!e.includes('gh repo list'), e);
});

test('AC5: a bare known host is rejected', T, () => {
  assert.equal(checkRepoLocation('https://github.com').ok, false);
});

test('AC6: a scheme-less known-host repo gets an https scheme', T, () => {
  assert.equal(locationOf('github.com/o/r'), 'https://github.com/o/r');
});

test('AC7: a github tree URL is reduced to owner/repo', T, () => {
  assert.equal(locationOf('https://github.com/o/r/tree/main'), 'https://github.com/o/r');
});

test('AC7: a github pull request URL is reduced to owner/repo', T, () => {
  assert.equal(locationOf('https://github.com/o/r/pull/12'), 'https://github.com/o/r');
});

test('AC7: a github tree/master URL is reduced to owner/repo', T, () => {
  assert.equal(locationOf('https://github.com/daneb/lightsOff/tree/master'), 'https://github.com/daneb/lightsOff');
});

test('AC8: an unrecognised third segment on github.com is rejected', T, () => {
  assert.match(errorOf('https://github.com/o/r/notapage'), /not a repository URL/i);
});

test('AC9: a bitbucket src URL is reduced to owner/repo', T, () => {
  assert.equal(locationOf('https://bitbucket.org/o/r/src/main'), 'https://bitbucket.org/o/r');
});

test('AC10: gitlab nested groups are kept unchanged', T, () => {
  assert.equal(locationOf('https://gitlab.com/g/sub/r'), 'https://gitlab.com/g/sub/r');
});

test('AC10: gitlab /-/ suffixes are stripped', T, () => {
  assert.equal(locationOf('https://gitlab.com/g/r/-/tree/main'), 'https://gitlab.com/g/r');
});

test('AC11: a valid scp-style location passes through unchanged', T, () => {
  assert.equal(locationOf('git@github.com:o/r.git'), 'git@github.com:o/r.git');
});

test('AC11: a self-hosted location passes through unchanged', T, () => {
  assert.equal(locationOf('https://git.example.com/x'), 'https://git.example.com/x');
});

test('AC11: a local absolute path passes through unchanged', T, () => {
  assert.equal(locationOf('/Users/you/code/project'), '/Users/you/code/project');
});

test('AC12: a trailing .git is kept', T, () => {
  assert.equal(locationOf('https://github.com/o/r.git'), 'https://github.com/o/r.git');
});
