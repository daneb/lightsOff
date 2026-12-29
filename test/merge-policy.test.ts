import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoMerge, githubRepo, mergeDecision, sameRepo, type MergeFacts } from '../src/safety/merge-policy.ts';
import type { ExecResult } from '../src/sandbox/exec.ts';

const issue = { repo: 'acme/app', number: 7, url: 'https://github.com/acme/app/issues/7', authorAssociation: 'MEMBER', injection: [] };
const low: MergeFacts = {
  issue, track: 'S', prRepo: 'acme/app', factoryRepo: false, repoAllows: true, slices: 1, reusedSlices: 0, grants: [],
  changedFiles: ['src/a.ts', 'test/a.test.ts'], criticalPaths: ['src/billing/**'], protectedPaths: ['.github/workflows/**'],
  tripwires: 0, securityFindings: 0,
};

test('a low-risk change from a collaborator issue may auto-merge', () => {
  const d = mergeDecision(low);
  assert.equal(d.auto, true);
  assert.match(d.reasons[0], /^low risk/);
  assert.equal(mergeDecision({ ...low, track: 'XS', issue: { ...issue, authorAssociation: 'owner' } }).auto, true);
});

test('each high-risk signal sends the PR to a human, with the reason', () => {
  const cases: [Partial<MergeFacts>, RegExp][] = [
    [{ issue: undefined }, /not from an issue/],
    [{ factoryRepo: true }, /factory's own repo/],
    [{ repoAllows: false }, /turned off/],
    [{ prRepo: 'acme/other' }, /not in this PR's repo/],
    [{ prRepo: undefined }, /not in this PR's repo/],
    [{ issue: { ...issue, authorAssociation: 'CONTRIBUTOR' } }, /not a repo collaborator/],
    [{ issue: { ...issue, authorAssociation: 'NONE' } }, /not a repo collaborator/],
    [{ issue: { ...issue, injection: ['ignore previous instructions'] } }, /prompt-injection/],
    [{ track: 'M' }, /track M is above S/],
    [{ track: 'L' }, /track L/],
    [{ slices: 2 }, /2 slices/],
    [{ reusedSlices: 1 }, /resumed run/],
    [{ grants: ['docs/x.md'] }, /path grants: docs\/x\.md/],
    [{ changedFiles: ['src/billing/charge.ts'] }, /critical paths: src\/billing\/charge\.ts/],
    [{ changedFiles: ['.github/workflows/ci.yml'] }, /protected paths/],
    [{ tripwires: 1 }, /1 tripwire/],
    [{ securityFindings: 2 }, /2 security finding/],
  ];
  for (const [change, reason] of cases) {
    const d = mergeDecision({ ...low, ...change });
    assert.equal(d.auto, false, `should need a human: ${JSON.stringify(change)}`);
    assert.ok(d.reasons.some((r) => reason.test(r)), `${JSON.stringify(change)} → ${d.reasons.join('; ')}`);
  }
});

test('every reason is listed, not just the first', () => {
  const d = mergeDecision({ ...low, track: 'M', tripwires: 1, factoryRepo: true });
  assert.equal(d.reasons.length, 3);
});

const TC = (n: number) => `tests changed after the developer reported a problem with them, in ${n} slice(s)`;

test('mergeDecision: tests corrected in 1 slice sends an otherwise low-risk PR to a human with only that reason', { timeout: 10_000 }, () => {
  const d = mergeDecision({ ...low, testCorrections: 1 });
  assert.equal(d.auto, false);
  assert.deepEqual(d.reasons, [TC(1)]);
});

test('mergeDecision: tests corrected in 3 slices names the count', { timeout: 10_000 }, () => {
  assert.deepEqual(mergeDecision({ ...low, track: 'XS', testCorrections: 3 }).reasons, [TC(3)]);
});

test('mergeDecision: the test-corrections reason comes last', { timeout: 10_000 }, () => {
  const d = mergeDecision({ ...low, securityFindings: 1, testCorrections: 1 });
  assert.equal(d.auto, false);
  assert.deepEqual(d.reasons, ['1 security finding(s)', TC(1)]);
});

test('mergeDecision: zero or missing testCorrections decides as before', { timeout: 10_000 }, () => {
  const before = mergeDecision(low);
  assert.deepEqual(mergeDecision({ ...low, testCorrections: 0 }), before);
  assert.equal(before.auto, true);
});

test('mergeDecision: without an issue, test corrections give only "not from an issue"', { timeout: 10_000 }, () => {
  const d = mergeDecision({ ...low, issue: undefined, testCorrections: 1 });
  assert.equal(d.auto, false);
  assert.deepEqual(d.reasons, ['not from an issue']);
});

const NBC = 'work without a behaviour change always needs a human review';

test('mergeDecision: work without a behaviour change sends an otherwise low-risk PR to a human with only that reason', { timeout: 10_000 }, () => {
  const d = mergeDecision({ ...low, noBehaviourChange: true });
  assert.equal(d.auto, false);
  assert.deepEqual(d.reasons, [NBC]);
});

test('mergeDecision: the no-behaviour-change reason comes last, after test corrections', { timeout: 10_000 }, () => {
  const d = mergeDecision({ ...low, testCorrections: 1, noBehaviourChange: true });
  assert.equal(d.auto, false);
  assert.deepEqual(d.reasons, [TC(1), NBC]);
});

test('mergeDecision: noBehaviourChange false decides as before', { timeout: 10_000 }, () => {
  const before = mergeDecision(low);
  assert.deepEqual(mergeDecision({ ...low, noBehaviourChange: false }), before);
  assert.equal(before.auto, true);
  assert.equal(before.reasons.length, 1);
});

test('mergeDecision: without an issue, noBehaviourChange true gives only "not from an issue"', { timeout: 10_000 }, () => {
  const d = mergeDecision({ ...low, issue: undefined, noBehaviourChange: true });
  assert.equal(d.auto, false);
  assert.deepEqual(d.reasons, ['not from an issue']);
});

test('mergeDecision: without an issue, noBehaviourChange false gives only "not from an issue"', { timeout: 10_000 }, () => {
  assert.deepEqual(mergeDecision({ ...low, issue: undefined, noBehaviourChange: false }).reasons, ['not from an issue']);
});

test('repo locations are compared as GitHub repos or paths', () => {
  assert.equal(githubRepo('https://github.com/daneb/lightsOff.git'), 'daneb/lightsoff');
  assert.equal(githubRepo('git@github.com:daneb/lightsOff.git'), 'daneb/lightsoff');
  assert.equal(githubRepo('https://github.com/daneb/lightsOff/'), 'daneb/lightsoff');
  assert.equal(githubRepo('/Users/x/repo'), undefined);
  assert.equal(sameRepo('git@github.com:daneb/lightsOff.git', 'https://github.com/daneb/lightsoff'), true);
  assert.equal(sameRepo('https://github.com/daneb/lightsOff', 'https://github.com/daneb/lightsOff-fork'), false);
  assert.equal(sameRepo('/tmp/repo/', '/tmp/repo'), true);
  assert.equal(sameRepo('/tmp/repo', 'https://github.com/a/repo'), false);
});

const res = (stdout: string, code = 0, stderr = ''): ExecResult => ({ code, stdout, stderr, timedOut: false, truncated: false, aborted: false, durationMs: 1 });

/** A fake gh: `checks` returns each scripted checks response in turn (the last one repeats). */
function fakeGh(checks: string[], mergeCode = 0) {
  const calls: string[][] = [];
  let i = 0;
  const gh = async (args: string[]) => {
    calls.push(args);
    if (args[1] === 'checks') return res(checks[Math.min(i++, checks.length - 1)]);
    if (args[1] === 'merge') return res('', mergeCode, mergeCode ? 'head commit does not match' : '');
    return res('');
  };
  return { gh, calls };
}

function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
}

const opts = { headSha: 'abc123def4567890', timeoutMs: 30 * 60_000, noChecksGraceMs: 3 * 60_000, pollMs: 20_000 };
const url = 'https://github.com/acme/app/pull/9';

test('auto-merge waits for CI, then squash-merges the commit the gates passed', async () => {
  const { gh, calls } = fakeGh(['[]', '[{"name":"test","bucket":"pending"}]', '[{"name":"test","bucket":"pass"},{"name":"docs","bucket":"skipping"}]']);
  const r = await autoMerge(url, { ...opts, gh, ...clock() });
  assert.equal(r.merged, true, r.detail);
  assert.deepEqual(calls[0], ['pr', 'ready', url]);
  assert.deepEqual(calls.at(-1), ['pr', 'merge', url, '--squash', '--match-head-commit', 'abc123def4567890']);
});

test('auto-merge leaves the PR to a human when CI fails, never shows up, stays pending, or the head moved', async () => {
  const failed = fakeGh(['[{"name":"test","bucket":"pending"}]', '[{"name":"test","bucket":"fail"}]']);
  const f = await autoMerge(url, { ...opts, gh: failed.gh, ...clock() });
  assert.deepEqual([f.merged, /CI failed: test/.test(f.detail)], [false, true]);
  assert.ok(!failed.calls.some((c) => c[1] === 'merge'));

  const none = fakeGh(['[]']);
  const n = await autoMerge(url, { ...opts, gh: none.gh, ...clock() });
  assert.deepEqual([n.merged, /no CI checks/.test(n.detail)], [false, true]);
  assert.ok(!none.calls.some((c) => c[1] === 'merge'));

  const pending = fakeGh(['[{"name":"test","bucket":"pending"}]']);
  const p = await autoMerge(url, { ...opts, gh: pending.gh, ...clock() });
  assert.deepEqual([p.merged, /still pending after 30 min/.test(p.detail)], [false, true]);

  const moved = fakeGh(['[{"name":"test","bucket":"pass"}]'], 1);
  const m = await autoMerge(url, { ...opts, gh: moved.gh, ...clock() });
  assert.deepEqual([m.merged, /merge refused: head commit does not match/.test(m.detail)], [false, true]);

  const cancelled = new AbortController();
  cancelled.abort();
  const c = await autoMerge(url, { ...opts, gh: fakeGh(['[{"name":"test","bucket":"pass"}]']).gh, ...clock(), signal: cancelled.signal });
  assert.equal(c.merged, false);
});
