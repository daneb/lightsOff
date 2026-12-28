import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEntries, totalsByDay } from '../src/index.js';

const one = (line) => parseEntries(line)[0];

// > ends on the next day, and its minutes are counted that way
test('counts the time on both sides of midnight', () => {
  assert.equal(one('2026-03-02 22:00-01:00 Acme: Deploy').minutes, 180);
  assert.equal(one('2026-03-02 23:59-00:00 Acme: Deploy').minutes, 1);
  assert.equal(one('2026-12-31 18:30-06:15 Acme: Deploy').minutes, 705);
});

// > `date`, `start` and `end` stay as they were written
test('keeps the entry on the day it started', () => {
  const entries = parseEntries('2026-03-02 22:00-01:00 Acme: Deploy');
  assert.deepEqual(entries, [{ date: '2026-03-02', start: '22:00', end: '01:00', minutes: 180, project: 'Acme', note: 'Deploy' }]);
  assert.deepEqual(totalsByDay(entries), [{ date: '2026-03-02', minutes: 180 }]);
});

// > An entry whose start and end are the same still has 0 minutes.
test('an entry without length stays at zero', () => {
  assert.equal(one('2026-03-02 22:00-22:00 Acme: Deploy').minutes, 0);
});
