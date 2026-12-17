import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { collectFollowUps, fileFollowUps, fingerprint, issueTitle, type FollowUp } from '../src/agents/followups.ts';
import { redactSecrets } from '../src/safety/scanners.ts';

const T = { timeout: 10_000 };
const R = 'owner/name';
type Res = { code: number; stdout: string; stderr: string };
const ok = (stdout = ''): Res => ({ code: 0, stdout, stderr: '' });
const sec = (severity: string, message: string, file?: string) => ({ severity, message, remediation: 'fix', ...(file ? { file } : {}) });
const rev = (severity: string, message: string, file = 'src/a.ts') => ({ severity, message, file });
const change = (followUps: string[]) => ({ summary: 's', filesChanged: [], concerns: [], followUps });
const fu = (text: string, file?: string): FollowUp => ({ text, role: 'developer', slice: 'S1', ...(file ? { file } : {}) });

function fakeGh(open: { number: number; body: string }[] = [], fail?: (a: string[]) => Res | 'throw' | undefined) {
  const calls: string[][] = [];
  let n = 100;
  const gh = async (args: string[]): Promise<Res> => {
    calls.push(args);
    const f = fail?.(args);
    if (f === 'throw') throw new Error('gh exploded');
    if (f) return f;
    if (args[0] === 'issue' && args[1] === 'list') return ok(JSON.stringify(open));
    if (args[0] === 'issue' && args[1] === 'create') return ok(`https://github.com/owner/name/issues/${++n}\n`);
    return ok();
  };
  return { gh, calls };
}
function run(followUps: FollowUp[], gh: (a: string[]) => Promise<Res>, prUrl?: string) {
  const events: { type: string; payload: any }[] = [];
  const p = fileFollowUps({ gh, repo: R, runId: 'run_abc', prUrl, followUps, emit: (type: string, payload: unknown) => events.push({ type, payload }) });
  return p.then((result: unknown) => ({ result, events }));
}
const creates = (calls: string[][]) => calls.filter((a) => a[0] === 'issue' && a[1] === 'create');
const arg = (a: string[], flag: string) => a[a.indexOf(flag) + 1];

test('AC1/AC2/AC3/AC5: collects low+medium security, minor review, then developer follow-ups in order', T, () => {
  const got = collectFollowUps([
    { role: 'developer', slice: 'S1', output: change(['Dev one.', 'Dev two.']) },
    { role: 'reviewer', slice: 'S1', output: { verdict: 'approve', summary: '', findings: [rev('blocker', 'b'), rev('major', 'ma'), rev('minor', 'Rev minor.', 'src/r.ts'), rev('nit', 'n')] } },
    { role: 'security', slice: 'S2', output: { verdict: 'pass', summary: '', findings: [sec('critical', 'c'), sec('high', 'h'), sec('medium', 'Sec med.', 'src/s.ts'), sec('low', 'Sec low.'), sec('info', 'i')] } },
  ]);
  assert.deepEqual(got, [
    { text: 'Sec med.', role: 'security', slice: 'S2', file: 'src/s.ts' },
    { text: 'Sec low.', role: 'security', slice: 'S2' },
    { text: 'Rev minor.', role: 'reviewer', slice: 'S1', file: 'src/r.ts' },
    { text: 'Dev one.', role: 'developer', slice: 'S1' },
    { text: 'Dev two.', role: 'developer', slice: 'S1' },
  ]);
});
test('AC4: findings mentioning false positive in any case are excluded', T, () => {
  const got = collectFollowUps([
    { role: 'security', slice: 'S1', output: { findings: [sec('low', 'This is a FALSE POSITIVE'), sec('medium', 'Real one.')] } },
    { role: 'reviewer', slice: 'S1', output: { findings: [rev('minor', 'False Positive, ignore'), rev('minor', 'Keep me.')] } },
  ]);
  assert.deepEqual(got.map((f: FollowUp) => f.text), ['Real one.', 'Keep me.']);
});

test('AC7: fingerprint is 16 hex of sha256(normalize(text) + \\n + path)', T, () => {
  const expected = createHash('sha256').update('add  caching now'.replace(/\s+/g, ' ') + '\nsrc/a.ts').digest('hex').slice(0, 16);
  assert.equal(fingerprint('Add \t caching\n NOW', 'src/a.ts'), expected);
  assert.equal(fingerprint('add caching now', 'src/a.ts'), expected);
  assert.notEqual(fingerprint('add caching now', 'src/b.ts'), expected);
  assert.equal(fingerprint('x'), createHash('sha256').update('x\n').digest('hex').slice(0, 16));
});
test('AC8: title is the first sentence, or the whole text', T, () => {
  assert.equal(issueTitle('Add caching. Also consider TTLs.'), 'Add caching.');
  assert.equal(issueTitle('Use v1.2 config! Then more'), 'Use v1.2 config!');
  assert.equal(issueTitle('No terminator here'), 'No terminator here');
});
test('AC9: long titles are cut at a word boundary and end with …', T, () => {
  const title = issueTitle(`${'word '.repeat(30)}end.`);
  assert.ok(title.length <= 80 && title.endsWith('…'), title);
  assert.match(title, /^(word )*word…$/);
  assert.ok(title.length >= 75, title);
});

test('AC10/AC11/AC12/AC16/AC19: lists, ensures labels, creates the issue and records the event', T, async () => {
  const { gh, calls } = fakeGh();
  const f: FollowUp = { text: 'Add caching. Also consider TTLs.', role: 'reviewer', slice: 'S3', file: 'src/c.ts' };
  const fp = fingerprint(f.text, f.file);
  const { result, events } = await run([f], gh, 'https://github.com/owner/name/pull/9');
  assert.deepEqual(calls.slice(0, 3), [
    ['issue', 'list', '--repo', R, '--label', 'factory', '--state', 'open', '--json', 'number,body', '--limit', '200'],
    ['label', 'create', 'factory', '--force', '--repo', R],
    ['label', 'create', 'follow-up', '--force', '--repo', R],
  ]);
  const c = calls[3];
  assert.deepEqual(c, ['issue', 'create', '--repo', R, '--title', 'Add caching.', '--body', arg(c, '--body'), '--label', 'factory', '--label', 'follow-up']);
  const body = arg(c, '--body');
  for (const s of [f.text, 'reviewer', 'S3', 'src/c.ts', 'run_abc', 'https://github.com/owner/name/pull/9']) assert.ok(body.includes(s), s);
  assert.ok(body.trimEnd().endsWith(`<!-- lightsoff:followup:${fp} -->`));
  const payload = { filed: [{ number: 101, url: 'https://github.com/owner/name/issues/101', fingerprint: fp }], skipped: [], overCap: 0 };
  assert.deepEqual(events, [{ type: 'run.followups.filed', payload }]);
  assert.deepEqual(result, payload);
});
test('AC13: a follow-up already open is skipped', T, async () => {
  const fp = fingerprint('Dev one.');
  const { gh, calls } = fakeGh([{ number: 4, body: `text\n<!-- lightsoff:followup:${fp} -->` }]);
  const { events } = await run([fu('Dev one.')], gh);
  assert.equal(creates(calls).length, 0);
  assert.equal(calls.filter((a) => a[0] === 'label').length, 0);
  assert.equal(events[0].payload.skipped[0].fingerprint, fp);
  assert.match(events[0].payload.skipped[0].reason, /already open/i);
});
test('AC14/AC15: duplicates are skipped and do not count toward the cap of 5', T, async () => {
  const { gh, calls } = fakeGh();
  const items = ['Item 1.', 'ITEM  1.', 'Item 2.', 'Item 3.', 'item 2.', 'Item 4.', 'Item 5.', 'Item 6.', 'Item 7.', 'Item 8.'].map((t) => fu(t));
  const { events } = await run(items, gh);
  assert.deepEqual(creates(calls).map((a) => arg(a, '--title')), ['Item 1.', 'Item 2.', 'Item 3.', 'Item 4.', 'Item 5.']);
  assert.equal(events[0].payload.overCap, 3);
  const dups = events[0].payload.skipped.filter((s: { reason: string }) => /duplicate/i.test(s.reason));
  assert.deepEqual(dups.map((s: { fingerprint: string }) => s.fingerprint), [fingerprint('Item 1.'), fingerprint('Item 2.')]);
});
test('AC17: nothing to file makes no label or create calls', T, async () => {
  const { gh, calls } = fakeGh();
  await run([], gh);
  assert.equal(calls.filter((a) => a[0] === 'label' || a[1] === 'create').length, 0);
});
test('AC18: title and body are redacted before reaching gh', T, async () => {
  const secret = ['gh', 'p_'].join('') + 'Zx9'.repeat(10);
  const text = `Rotate ${secret} soon`;
  const { gh, calls } = fakeGh();
  await run([fu(text)], gh);
  const c = creates(calls)[0];
  assert.ok(!c.some((a) => a.includes(secret)));
  assert.equal(arg(c, '--title'), redactSecrets(text).text);
  assert.ok(arg(c, '--body').includes(redactSecrets(text).text));
});
for (const step of ['list', 'label', 'create']) {
  for (const mode of ['code', 'throw'] as const) {
    test(`AC20: gh ${step} failing (${mode}) is recorded, not thrown`, T, async () => {
      const hit = (a: string[]) => (step === 'label' ? a[0] === 'label' : a[1] === step);
      const { gh } = fakeGh([], (a) => (hit(a) ? (mode === 'throw' ? 'throw' : { code: 1, stdout: '', stderr: 'gh broke' }) : undefined));
      const { events } = await run([fu('Dev one.')], gh);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, 'run.followups.filed');
      assert.match(JSON.stringify(events[0].payload), mode === 'throw' ? /gh exploded/ : /gh broke/);
    });
  }
}
