import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paidByDay } from '../src/index.js';

const on = (date, minutes) => ({ date, start: '09:00', end: '10:00', minutes, project: 'Acme', note: '' });
const paid = (minutes, options) => paidByDay([on('2026-03-02', minutes)], options)[0].minutes;

// > A day with more than `after` minutes of work has `minutes` taken off.
test('takes the break off a long day', () => {
  assert.equal(paid(480), 450);
  assert.equal(paid(390), 360);
});

// > The break never takes a day below `after`: 365 minutes become 360, not 335.
test('never goes below the limit', () => {
  assert.equal(paid(365), 360);
  assert.equal(paid(361), 360);
});

// > A day with exactly `after` minutes, or less, stays as it is.
test('leaves a short day alone', () => {
  assert.equal(paid(360), 360);
  assert.equal(paid(45), 45);
});

// > What counts is the whole day, not each entry.
// > it returns `{ date, minutes }` objects, earliest first
test('looks at whole days', () => {
  const entries = [on('2026-03-03', 200), on('2026-03-02', 240), on('2026-03-02', 240), on('2026-03-03', 100)];
  assert.deepEqual(paidByDay(entries), [{ date: '2026-03-02', minutes: 450 }, { date: '2026-03-03', minutes: 300 }]);
  assert.deepEqual(paidByDay([]), []);
});

// > Each option can be given without the other. An `after` of 0 works.
test('takes other limits', () => {
  assert.equal(paid(480, { after: 240 }), 450);
  assert.equal(paid(480, { minutes: 45 }), 435);
  assert.equal(paid(480, { after: 470, minutes: 60 }), 470);
  assert.equal(paid(480, { after: 0 }), 450);
  assert.equal(paid(20, { after: 0 }), 0);
});
