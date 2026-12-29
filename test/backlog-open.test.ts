import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { onGithub, openWork, pickerView, type IssueWork, type PickerStatus } from '../web/src/picker.ts';

const T = { timeout: 10_000 };
const work = (id: string, status: string, createdAt: string, o: Partial<IssueWork> = {}): IssueWork => ({ id, status, createdAt, repoId: 'app', issue: { number: 5 }, ...o });
const works = (...w: IssueWork[]) => Object.fromEntries(w.map((x) => [x.id, x]));
const day = (n: number) => `2026-06-0${n}T12:00:00.000Z`;

test('AC1: unfinished work for the issue is found, whatever it waits for', T, () => {
  for (const s of ['scoping', 'needs-info', 'spec-review', 'awaiting-approval', 'split-proposed', 'queued', 'running', 'waiting-quota', 'blocked']) {
    assert.equal(openWork(works(work('wk1', s, day(1))), 'app', 5), 'wk1', s);
  }
});
test('AC2: finished work, other issues, other repos and work without an issue are not', T, () => {
  for (const s of ['done', 'failed', 'halted', 'cancelled', 'interrupted', 'rejected', 'split']) assert.equal(openWork(works(work('wk1', s, day(1))), 'app', 5), undefined, s);
  assert.equal(openWork(works(work('wk1', 'running', day(1), { issue: { number: 6 } })), 'app', 5), undefined);
  assert.equal(openWork(works(work('wk1', 'running', day(1), { repoId: 'lib' })), 'app', 5), undefined);
  assert.equal(openWork(works(work('wk1', 'running', day(1), { issue: undefined })), 'app', 5), undefined);
  assert.equal(openWork({}, 'app', 5), undefined);
});
test('AC3: of several, the newest unfinished one is used', T, () => {
  const w = [work('wk1', 'running', day(1)), work('wk3', 'queued', day(3)), work('wk2', 'running', day(2)), work('wk4', 'done', day(4))];
  assert.equal(openWork(works(...w), 'app', 5), 'wk3');
  assert.equal(openWork(works(...w.reverse()), 'app', 5), 'wk3');
});
test('AC4: a repo that is not on GitHub gets no advice to turn automatic start on', T, () => {
  const p: PickerStatus = { on: [], label: 'ready', paused: false };
  assert.deepEqual(pickerView(p, 'demo', 'noon', false), { title: 'Automatic start is off.', text: 'It only works for repositories on GitHub.' });
  assert.match(pickerView(p, 'demo', 'noon', true).text, /^To let the factory start /);
  assert.deepEqual(pickerView(p, 'demo', 'noon'), pickerView(p, 'demo', 'noon', true));
});
test('AC5: GitHub locations are told apart from other ones', T, () => {
  for (const l of ['https://github.com/acme/app.git', 'https://github.com/acme/app', 'git@github.com:acme/app.git', 'ssh://git@github.com/acme/app.git', ' https://GitHub.com/acme/app ']) assert.equal(onGithub(l), true, l);
  for (const l of ['/Users/me/demo', '/Users/me/github.com/acme/app', 'https://gitlab.com/acme/app.git', 'https://notgithub.com/acme/app', 'https://gitlab.com/github.com/app', 'https://githubxcom/acme/app', '/mirrors/git@github.com:acme/app', '']) assert.equal(onGithub(l), false, l);
});
test('AC6: the Backlog page uses them', T, () => {
  const page = readFileSync(join(import.meta.dirname, '../web/src/views/Backlog.tsx'), 'utf8');
  assert.match(page, /openWork\(state\.works, repoId, it\.number\)/);
  assert.match(page, /onGithub\(/);
  assert.match(page, /pickerView\(status, repoId, time, \w+\)/);
});
