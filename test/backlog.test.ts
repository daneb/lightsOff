import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as backlog from '../src/agents/backlog.ts';
import { BacklogError, listBacklog } from '../src/agents/backlog.ts';
import { complexityScore } from '../src/agents/supervisor.ts';

const T = { timeout: 10_000 };
const REPOS = [
  { id: 'app', location: 'https://github.com/owner/name' },
  { id: 'local', location: '/tmp/some/local/repo' },
];
const LIST_ARGS = ['issue', 'list', '--repo', 'owner/name', '--state', 'open', '--limit', '200', '--json', 'number,title,labels,createdAt,url,author'];
type Res = { code: number; stdout: string; stderr: string };
type Raw = { number: number; labels: string[]; createdAt?: string };

const issue = ({ number, labels, createdAt = '2026-01-01T00:00:00Z' }: Raw) => ({
  number, title: `Issue ${number}`, url: `https://github.com/owner/name/issues/${number}`, createdAt,
  author: { login: 'someone' }, labels: labels.map((name) => ({ name })),
});

function fakeGh(issues: Raw[], res?: Res) {
  const calls: string[][] = [];
  const gh = async (args: string[]): Promise<Res> => {
    calls.push(args);
    return res ?? { code: 0, stdout: JSON.stringify(issues.map(issue)), stderr: '' };
  };
  return { gh, calls };
}

async function rejection(p: Promise<unknown>): Promise<BacklogError> {
  try { await p; } catch (err) { return err as BacklogError; }
  throw new Error('expected a rejection');
}

test('AC1.1: lists open issues via gh issue list with label-derived fields', T, async () => {
  const { gh, calls } = fakeGh([{ number: 7, labels: ['type:bug', 'priority:P2', 'size:M', 'other'], createdAt: '2026-03-04T05:06:07Z' }]);
  const items = await listBacklog(gh, REPOS, 'app');
  assert.deepEqual(calls, [LIST_ARGS]);
  assert.equal(items.length, 1);
  const [item] = items;
  assert.deepEqual(Object.keys(item).sort(), ['author', 'createdAt', 'labels', 'number', 'priority', 'size', 'title', 'triaged', 'type', 'url']);
  assert.equal(item.number, 7);
  assert.equal(item.title, 'Issue 7');
  assert.equal(item.url, 'https://github.com/owner/name/issues/7');
  assert.equal(item.createdAt, '2026-03-04T05:06:07Z');
  assert.equal(item.type, 'bug');
  assert.equal(item.priority, 'P2');
  assert.equal(item.size, 'M');
  assert.equal(item.triaged, true);
});

test('AC1.2: the highest valid priority wins when several are present', T, async () => {
  const { gh } = fakeGh([{ number: 1, labels: ['priority:P1', 'priority:P0'] }]);
  const [a] = await listBacklog(gh, REPOS, 'app');
  assert.equal(a.priority, 'P0');
  assert.equal(a.triaged, true);
});

test('AC1.2: non-enum priorities are ignored and leave the issue untriaged', T, async () => {
  const { gh } = fakeGh([{ number: 2, labels: ['priority:high', 'priority:P4'] }]);
  const [b] = await listBacklog(gh, REPOS, 'app');
  assert.equal(b.priority ?? undefined, undefined);
  assert.equal(b.triaged, false);
});

test('AC1.2: unrecognised type and size labels are ignored', T, async () => {
  const { gh } = fakeGh([{ number: 3, labels: ['type:enhancement', 'size:XXL', 'priority:P1'] }]);
  const [c] = await listBacklog(gh, REPOS, 'app');
  assert.equal(c.type ?? undefined, undefined);
  assert.equal(c.size ?? undefined, undefined);
});

test('AC1.3: sorts by priority, then bug first, then size, then oldest, untriaged last', T, async () => {
  const { gh } = fakeGh([
    { number: 1, labels: [], createdAt: '2020-01-01T00:00:00Z' },
    { number: 2, labels: ['priority:P3', 'type:bug'] },
    { number: 3, labels: ['priority:P1', 'type:feature', 'size:XS'] },
    { number: 4, labels: ['priority:P1', 'type:bug', 'size:L'] },
    { number: 5, labels: ['priority:P1', 'type:feature'] },
    { number: 6, labels: ['priority:P1', 'type:feature', 'size:XL'] },
    { number: 7, labels: ['priority:P0', 'type:chore'] },
    { number: 8, labels: ['priority:P1', 'type:feature', 'size:S'], createdAt: '2026-06-01T00:00:00Z' },
    { number: 9, labels: ['priority:P1', 'type:feature', 'size:S'], createdAt: '2025-06-01T00:00:00Z' },
    { number: 10, labels: ['priority:P2', 'size:M'] },
  ]);
  const items = await listBacklog(gh, REPOS, 'app');
  assert.deepEqual(items.map((i: { number: number }) => i.number), [7, 4, 3, 9, 8, 6, 5, 10, 2, 1]);
});

test('AC1.4: a repo without a GitHub remote is a 400 and gh is not called', T, async () => {
  const { gh, calls } = fakeGh([]);
  const err = await rejection(listBacklog(gh, REPOS, 'local'));
  assert.ok(err instanceof BacklogError, String(err));
  assert.equal(err.status, 400);
  assert.deepEqual(calls, []);
});

test('AC1.5: an unknown repoId is a 404 and gh is not called', T, async () => {
  const { gh, calls } = fakeGh([]);
  const err = await rejection(listBacklog(gh, REPOS, 'nope'));
  assert.ok(err instanceof BacklogError, String(err));
  assert.equal(err.status, 404);
  assert.deepEqual(calls, []);
});

test('AC1.6: a failing gh list is a 502 carrying at most 300 chars of its error', T, async () => {
  const stderr = `${'e'.repeat(250)}MIDDLE${'z'.repeat(250)}`;
  const { gh } = fakeGh([], { code: 1, stdout: '', stderr });
  const err = await rejection(listBacklog(gh, REPOS, 'app'));
  assert.ok(err instanceof BacklogError, String(err));
  assert.equal(err.status, 502);
  assert.ok(!err.message.includes(stderr), 'full gh error must be trimmed');
  assert.ok(err.message.includes(stderr.slice(0, 300)) || err.message.includes(stderr.slice(-300)), err.message);
  assert.ok(err.message.length <= 400, `message too long: ${err.message.length}`);
});

// S2: deterministic triage and non-overwriting label write-back.
const triage = (issue: { title: string; body: string }) => (backlog as any).deterministicTriage(issue);
const applyLabels = (gh: unknown, slug: string, issue: { number: number; labels: string[] }, a: object) =>
  (backlog as any).applyTriageLabels(gh, slug, issue, a);

function labelGh(repoLabels: string[]) {
  const calls: string[][] = [];
  const gh = async (args: string[]): Promise<Res> => {
    calls.push(args);
    const out = args[0] === 'label' && args[1] === 'list' ? JSON.stringify(repoLabels.map((name) => ({ name }))) : '';
    return { code: 0, stdout: out, stderr: '' };
  };
  return { gh, calls };
}

/** Labels passed via --add-label (repeated flags or comma-separated). */
const addedLabels = (args: string[]) =>
  args.flatMap((a, i) => (args[i - 1] === '--add-label' ? a.split(',') : [])).sort();

test('AC3.1: a bug keyword in the title matches as a whole word, case-insensitive', T, () => {
  assert.equal(triage({ title: 'App CRASH on start', body: '' }).type, 'bug');
});

test('AC3.1: "debug" does not match "bug", so the issue is a feature', T, () => {
  assert.equal(triage({ title: 'Flags', body: 'add a debug flag' }).type, 'feature');
});

test('AC3.2: priority is P2 and size is the complexityScore track of the issue text', T, () => {
  const issue = { title: 'Login session token', body: 'payment migration for the billing schema' };
  const expected = complexityScore(`${issue.title}\n\n${issue.body}`, undefined, { files: [] }).track;
  const result = triage(issue);
  assert.equal(result.priority, 'P2');
  assert.equal(result.size, expected);
  assert.notEqual(result.size, 'XS');
});

test('AC4.1: only missing categories are labelled and nothing is removed', T, async () => {
  const { gh, calls } = labelGh(['type:chore', 'priority:P1', 'size:S']);
  await applyLabels(gh, 'owner/name', { number: 12, labels: ['type:chore'] }, { type: 'bug', priority: 'P1', size: 'S' });
  const edits = calls.filter((c) => c[0] === 'issue' && c[1] === 'edit');
  assert.equal(edits.length, 1);
  assert.deepEqual(edits[0].slice(0, 5), ['issue', 'edit', '12', '--repo', 'owner/name']);
  assert.deepEqual(addedLabels(edits[0]), ['priority:P1', 'size:S']);
  assert.ok(!calls.flat().some((a) => a.startsWith('--remove-label')), 'no label may be removed');
});

test('AC4.2: missing repo labels are created without --force before the edit', T, async () => {
  const { gh, calls } = labelGh(['priority:P1']);
  await applyLabels(gh, 'owner/name', { number: 12, labels: ['type:chore'] }, { type: 'bug', priority: 'P1', size: 'S' });
  assert.ok(calls.some((c) => c.join(' ') === 'label list --repo owner/name --json name --limit 200'), JSON.stringify(calls));
  const creates = calls.filter((c) => c[0] === 'label' && c[1] === 'create');
  assert.deepEqual(creates.map((c) => c.slice(0, 5)), [['label', 'create', 'size:S', '--repo', 'owner/name']]);
  assert.ok(!creates[0].includes('--force'));
  const createAt = calls.indexOf(creates[0]);
  const editAt = calls.findIndex((c) => c[0] === 'issue' && c[1] === 'edit');
  assert.ok(createAt >= 0 && createAt < editAt, 'label create must come before the edit');
});

test('AC4.3: gh arguments are separate argv elements and issue text never reaches them', T, async () => {
  const { gh, calls } = labelGh([]);
  const title = 'Boom $(touch /tmp/x); `id` | rm -rf ~ && echo "pwned"';
  await applyLabels(gh, 'owner/name', { number: 5, labels: [], title } as never, { type: 'bug', priority: 'P0', size: 'XS' });
  assert.ok(calls.length > 0);
  assert.ok(calls.every((c) => c.every((a) => typeof a === 'string' && !a.includes(title) && !/[;|&`$]/.test(a))), JSON.stringify(calls));
  assert.ok(calls.some((c) => c.includes('owner/name') && c.includes('5')));
});
