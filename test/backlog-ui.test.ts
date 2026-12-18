import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const T = { timeout: 10_000 };
const read = (rel: string) => {
  const url = new URL(rel, import.meta.url);
  return existsSync(url) ? readFileSync(url, 'utf8') : '';
};
const backlogTsx = read('../web/src/views/Backlog.tsx');
const mainTsx = read('../web/src/main.tsx');
const apiTs = read('../web/src/api.ts');

test('AC5a: web/src/views/Backlog.tsx exists and exports a Backlog component', T, () => {
  assert.ok(existsSync(new URL('../web/src/views/Backlog.tsx', import.meta.url)));
  assert.match(backlogTsx, /export function Backlog\b|export const Backlog\b/);
});

test('AC5a: main.tsx has a "backlog" nav entry labelled Backlog', T, () => {
  assert.match(mainTsx, /\['backlog',\s*'Backlog'/);
});

test('AC5a: main.tsx imports the Backlog view and renders it on the backlog route', T, () => {
  assert.match(mainTsx, /import \{ Backlog \} from '\.\/views\/Backlog(\.tsx)?'/);
  assert.match(mainTsx, /pageBase === 'backlog' && <Backlog\b/);
});

test('AC5a: the Backlog page has a repo picker (select over repos)', T, () => {
  assert.match(backlogTsx, /<select\b/);
  assert.match(backlogTsx, /repos/);
});

test('AC5b: the Backlog page loads the list from GET /api/backlog/:repoId', T, () => {
  assert.match(backlogTsx, /get\b[^(]*\(\s*`\/api\/backlog\/\$\{[^}]+\}`/);
});

test('AC5b: the table links #number to the item url and shows title, type, priority, size and labels', T, () => {
  assert.match(backlogTsx, /<table\b/);
  assert.match(backlogTsx, /href=\{[^}]*\.url\}/);
  assert.match(backlogTsx, /#\{[^}]*\.number\}/);
  assert.match(backlogTsx, /\.title\b/);
  assert.match(backlogTsx, /\.type\b/);
  assert.match(backlogTsx, /\.priority\b/);
  assert.match(backlogTsx, /\.size\b/);
  assert.match(backlogTsx, /\.labels\b/);
});

test('AC5c: missing type, priority or size render as a dash', T, () => {
  assert.match(backlogTsx, /\.type \?\? '[—-]'/);
  assert.match(backlogTsx, /\.priority \?\? '[—-]'/);
  assert.match(backlogTsx, /\.size \?\? '[—-]'/);
});

test('AC5d: the Backlog page has an empty state for an empty list', T, () => {
  assert.match(backlogTsx, /\.length === 0/);
});

test('AC5d: the Backlog page catches load errors and shows the message', T, () => {
  assert.match(backlogTsx, /\.catch\(/);
  assert.match(backlogTsx, /\.message/);
});

test('AC6a: a Start button posts to /api/work/from-issue with repoId and the #number issue', T, () => {
  assert.match(backlogTsx, />\s*Start\s*</);
  assert.match(backlogTsx, /post\b[^(]*\(\s*'\/api\/work\/from-issue'/);
  assert.match(backlogTsx, /issue:\s*`#\$\{[^}]*\.number\}`/);
  assert.match(backlogTsx, /repoId/);
});

test('AC6a: on success the new work item opens via go(`work/...`)', T, () => {
  assert.match(backlogTsx, /go\(\s*`work\/\$\{/);
});

test('AC6b: "Triage untriaged" posts to /api/backlog/:repoId/triage', T, () => {
  assert.match(backlogTsx, /Triage untriaged/);
  assert.match(backlogTsx, /post\b[^(]*\(\s*`\/api\/backlog\/\$\{[^}]+\}\/triage`/);
});

test('AC6b: triage results show number, status, labels added and error', T, () => {
  assert.match(backlogTsx, /\.status\b/);
  assert.match(backlogTsx, /\.labelsAdded\b/);
  assert.match(backlogTsx, /\.error\b/);
  // The route answers { repoId, results }, not a bare array.
  assert.match(backlogTsx, /const \{ results \} = await post/);
});

test('AC6c: the Triage untriaged button is disabled while the request runs and re-enabled in finally', T, () => {
  assert.match(backlogTsx, /disabled=\{[^}]*triag/i);
  assert.match(backlogTsx, /\.finally\(|finally\s*\{/);
});

test('AC6d: api.ts exports an ApiError carrying the HTTP status', T, () => {
  assert.match(apiTs, /export class ApiError extends Error/);
  assert.match(apiTs, /status/);
  assert.match(apiTs, /throw new ApiError\(/);
});

test('AC6d: a 409 from triage shows "A triage is already running"', T, () => {
  assert.match(backlogTsx, /ApiError/);
  assert.match(backlogTsx, /status === 409/);
  assert.match(backlogTsx, /A triage is already running/);
});
