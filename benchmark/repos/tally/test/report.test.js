import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEntries, renderReport, toCsv, totalsByDay, totalsByProject } from '../src/index.js';

const entries = parseEntries(`
2026-03-03 09:00-09:30 Globex: Planning
2026-03-02 09:00-10:30 Acme: Fix the login page
2026-03-02 13:00-14:00 Acme: Review
`);

test('adds up projects, largest first', () => {
  assert.deepEqual(totalsByProject(entries), [
    { project: 'Acme', minutes: 150 },
    { project: 'Globex', minutes: 30 },
  ]);
});

test('adds up days, earliest first', () => {
  assert.deepEqual(totalsByDay(entries), [
    { date: '2026-03-02', minutes: 150 },
    { date: '2026-03-03', minutes: 30 },
  ]);
});

test('renders a report', () => {
  assert.equal(renderReport(entries), 'Acme    2h 30m\nGlobex  30m\nTotal   3h');
});

test('a report without entries has a total of zero', () => {
  assert.equal(renderReport([]), 'Total  0m');
});

test('writes CSV', () => {
  assert.equal(toCsv(entries.slice(0, 1)), 'date,start,end,minutes,project,note\n2026-03-03,09:00,09:30,30,Globex,Planning\n');
});
