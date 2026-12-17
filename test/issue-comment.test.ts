import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commentOnIssue, commentOnIssueOnce, issueCommentText } from '../src/agents/issues.ts';
import type { IssueLink } from '../src/safety/merge-policy.ts';

const T = { timeout: 10_000 };
const PR = 'https://github.com/owner/name/pull/9';
type Res = { code: number; stdout: string; stderr: string };
const issue: IssueLink = { repo: 'owner/name', number: 3, url: 'https://github.com/owner/name/issues/3', authorAssociation: 'OWNER', injection: [] };
function fakeGh(res: Res | Error = { code: 0, stdout: 'https://github.com/owner/name/issues/3#issuecomment-1\n', stderr: '' }) {
  const calls: string[][] = [];
  const gh = async (args: string[]): Promise<Res> => {
    calls.push(args);
    if (res instanceof Error) throw res;
    return res;
  };
  return { gh, calls };
}
function recorder() {
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  return { events, emit: (type: string, payload: Record<string, unknown>) => { events.push({ type, payload }); } };
}

test('AC4a: commentOnIssue runs gh issue comment with separate argv elements', T, async () => {
  const { gh, calls } = fakeGh();
  const text = `${PR}\n\nThe factory will merge it when CI passes.`;
  const r = await commentOnIssue(gh, issue, text);
  assert.deepEqual(calls, [['issue', 'comment', '3', '--repo', 'owner/name', '--body', text]]);
  assert.equal(r.ok, true);
});
test('AC4a: auto decision text has the PR URL then the CI merge sentence', T, () => {
  const text = issueCommentText(PR, { auto: true, reasons: [] });
  const i = text.indexOf(PR);
  assert.ok(i >= 0 && text.indexOf('The factory will merge it when CI passes.') > i, text);
});
test('AC4b: human-review text has the PR URL, the reason heading and one bullet per reason', T, () => {
  const text = issueCommentText(PR, { auto: false, reasons: ['r1', 'r2'] });
  const lines = text.split('\n');
  const idx = [text.indexOf(PR), text.indexOf('It needs a human review because:'), lines.indexOf('- r1'), lines.indexOf('- r2')];
  assert.ok(idx.every((v) => v >= 0), text);
  assert.ok(idx[0] < idx[1]);
  assert.ok(lines.indexOf('- r1') < lines.indexOf('- r2'));
  assert.doesNotMatch(text, /will merge it when CI passes/);
});
test('AC5a: a successful comment appends one work.issue.commented with ok: true', T, async () => {
  const { gh, calls } = fakeGh();
  const { events, emit } = recorder();
  await commentOnIssueOnce({ gh, issue, prUrl: PR, decision: { auto: true, reasons: [] }, events: [], emit });
  assert.equal(calls.length, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'work.issue.commented');
  assert.equal(events[0].payload.prUrl, PR);
  assert.equal(events[0].payload.ok, true);
  assert.equal(typeof events[0].payload.detail, 'string');
});
test('AC5b: an existing work.issue.commented for the same prUrl skips gh and appends nothing', T, async () => {
  const { gh, calls } = fakeGh();
  const { events, emit } = recorder();
  const prior = [{ type: 'work.issue.commented', payload: { prUrl: PR, ok: true, detail: 'done' } }];
  await commentOnIssueOnce({ gh, issue, prUrl: PR, decision: { auto: true, reasons: [] }, events: prior, emit });
  assert.equal(calls.length, 0);
  assert.equal(events.length, 0);
});
test('AC5b: a work.issue.commented for a different prUrl does not block the comment', T, async () => {
  const { gh, calls } = fakeGh();
  const { emit } = recorder();
  const prior = [{ type: 'work.issue.commented', payload: { prUrl: 'https://github.com/owner/name/pull/1', ok: true, detail: '' } }];
  await commentOnIssueOnce({ gh, issue, prUrl: PR, decision: { auto: true, reasons: [] }, events: prior, emit });
  assert.equal(calls.length, 1);
});
test('AC5c: gh exiting non-zero records ok: false with the failure and does not throw', T, async () => {
  const { gh } = fakeGh({ code: 1, stdout: '', stderr: 'HTTP 403: forbidden' });
  const { events, emit } = recorder();
  await commentOnIssueOnce({ gh, issue, prUrl: PR, decision: { auto: false, reasons: ['r1'] }, events: [], emit });
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.ok, false);
  assert.match(String(events[0].payload.detail), /403/);
});
test('AC5c: gh throwing records ok: false with the error and does not throw', T, async () => {
  const { gh } = fakeGh(new Error('spawn gh ENOENT'));
  const { events, emit } = recorder();
  await commentOnIssueOnce({ gh, issue, prUrl: PR, decision: { auto: true, reasons: [] }, events: [], emit });
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.ok, false);
  assert.match(String(events[0].payload.detail), /ENOENT/);
});
test('AC4c: no IssueLink means no gh call and no event', T, async () => {
  const { gh, calls } = fakeGh();
  const { events, emit } = recorder();
  await commentOnIssueOnce({ gh, issue: undefined, prUrl: PR, decision: { auto: true, reasons: [] }, events: [], emit });
  assert.equal(calls.length + events.length, 0);
});
test('AC4c: issue work without a PR means no gh call and no event', T, async () => {
  const { gh, calls } = fakeGh();
  const { events, emit } = recorder();
  await commentOnIssueOnce({ gh, issue, prUrl: undefined, decision: { auto: true, reasons: [] }, events: [], emit });
  assert.equal(calls.length + events.length, 0);
});
