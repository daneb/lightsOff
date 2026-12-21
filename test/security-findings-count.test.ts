import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pipeline from '../src/agents/pipeline.ts';
import { mergeDecision, type MergeFacts } from '../src/safety/merge-policy.ts';
import { collectFollowUps } from '../src/agents/followups.ts';
import type { SecurityFinding } from '../src/contracts/schemas.ts';

/**
 * S1: the security stage's contribution to the run's `securityFindings` count.
 * Expected export from src/agents/pipeline.ts:
 *   countSecurityFindings(scannerFindings: SecurityFinding[], agentFindings: SecurityFinding[]): number
 * Every scanner finding counts; security-agent findings count unless their severity is `info`.
 */
type Count = (scanner: SecurityFinding[], agent: SecurityFinding[]) => number;
const count = (scanner: SecurityFinding[], agent: SecurityFinding[]): number => {
  const fn = (pipeline as unknown as { countSecurityFindings?: Count }).countSecurityFindings;
  assert.equal(typeof fn, 'function', 'pipeline.ts must export countSecurityFindings(scannerFindings, agentFindings)');
  return fn!(scanner, agent);
};

const T = { timeout: 10_000 };
const f = (severity: SecurityFinding['severity'], message = `${severity} finding`): SecurityFinding => ({ severity, message, remediation: 'fix it' });

const issue = { repo: 'acme/app', number: 7, url: 'https://github.com/acme/app/issues/7', authorAssociation: 'MEMBER', injection: [] };
const low: MergeFacts = {
  issue, track: 'S', prRepo: 'acme/app', factoryRepo: false, repoAllows: true, slices: 1, reusedSlices: 0, grants: [],
  changedFiles: ['src/a.ts', 'test/a.test.ts'], criticalPaths: [], protectedPaths: [], tripwires: 0, securityFindings: 0,
};
const decide = (securityFindings: number) => mergeDecision({ ...low, securityFindings });
const hasFindingReason = (reasons: string[]) => reasons.some((r) => /security finding\(s\)/.test(r));

test('AC1: a single info finding from the security agent counts as 0', T, () => {
  assert.equal(count([], [f('info')]), 0);
});

test('AC1: several info findings from the security agent count as 0', T, () => {
  assert.equal(count([], [f('info'), f('info'), f('info')]), 0);
});

test('AC1: info-only agent findings leave a low-risk run auto-merging with no security-finding reason', T, () => {
  const d = decide(count([], [f('info'), f('info')]));
  assert.equal(d.auto, true);
  assert.equal(hasFindingReason(d.reasons), false);
});

test('AC2: a low agent finding counts as 1', T, () => {
  assert.equal(count([], [f('low')]), 1);
});

test('AC2: a medium agent finding counts as 1', T, () => {
  assert.equal(count([], [f('medium')]), 1);
});

test('AC2: a high agent finding counts as 1', T, () => {
  assert.equal(count([], [f('high')]), 1);
});

test('AC2: a critical agent finding counts as 1', T, () => {
  assert.equal(count([], [f('critical')]), 1);
});

test('AC2: [info, low] counts as 1 and blocks auto-merge with "1 security finding(s)"', T, () => {
  const n = count([], [f('info'), f('low')]);
  const d = decide(n);
  assert.equal(n, 1);
  assert.equal(d.auto, false);
  assert.ok(d.reasons.includes('1 security finding(s)'), d.reasons.join('; '));
});

test('AC2: [info, info, high, medium] counts as 2 and blocks auto-merge with "2 security finding(s)"', T, () => {
  const n = count([], [f('info'), f('info'), f('high'), f('medium')]);
  const d = decide(n);
  assert.equal(n, 2);
  assert.equal(d.auto, false);
  assert.ok(d.reasons.includes('2 security finding(s)'), d.reasons.join('; '));
});

test('AC2: no findings at all count as 0', T, () => {
  assert.equal(count([], []), 0);
});

test('AC3: an info scanner finding still counts', T, () => {
  assert.equal(count([f('info')], []), 1);
});

test('AC3: 1 scanner finding plus agent [info] counts as 1 and blocks auto-merge', T, () => {
  const n = count([f('low')], [f('info')]);
  const d = decide(n);
  assert.equal(n, 1);
  assert.equal(d.auto, false);
  assert.ok(d.reasons.includes('1 security finding(s)'), d.reasons.join('; '));
});

test('AC3: 2 scanner findings plus agent [info, low] counts as 3 and blocks auto-merge', T, () => {
  const n = count([f('info'), f('critical')], [f('info'), f('low')]);
  const d = decide(n);
  assert.equal(n, 3);
  assert.equal(d.auto, false);
  assert.ok(d.reasons.includes('3 security finding(s)'), d.reasons.join('; '));
});

test('AC4 (regression): counting does not mutate the agent findings that are recorded in the ledger', T, () => {
  const agent = [f('info', 'note A'), f('low', 'note B')];
  const before = structuredClone(agent);
  count([], agent);
  assert.deepEqual(agent, before);
});

test('AC4 (regression): follow-ups from security findings are unchanged by info findings', T, () => {
  const output = { findings: [f('info', 'Info note.'), f('low', 'Low issue.'), f('medium', 'Medium issue.')] };
  assert.deepEqual(collectFollowUps([{ role: 'security', slice: 'S1', output }]), [
    { text: 'Low issue.', role: 'security', slice: 'S1' },
    { text: 'Medium issue.', role: 'security', slice: 'S1' },
  ]);
});
