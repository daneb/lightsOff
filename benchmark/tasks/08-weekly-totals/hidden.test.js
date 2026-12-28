import { test } from 'node:test';
import assert from 'node:assert/strict';
import { totalsByWeek } from '../src/index.js';

const on = (date, minutes = 60) => ({ date, start: '09:00', end: '10:00', minutes, project: 'Acme', note: '' });
const week = (date, options) => totalsByWeek([on(date)], options)[0].week;

// > an entry on Wednesday 2026-03-04 belongs to the week `2026-03-02`
// > It returns `{ week, minutes }` objects, earliest first
test('adds up weeks, earliest first', () => {
  assert.deepEqual(totalsByWeek([on('2026-03-11', 5), on('2026-03-04', 30), on('2026-03-06', 15)]), [
    { week: '2026-03-02', minutes: 45 },
    { week: '2026-03-09', minutes: 5 },
  ]);
  assert.deepEqual(totalsByWeek([]), []);
});

// > Weeks start on Monday.
test('a week runs from Monday to Sunday', () => {
  assert.equal(week('2026-03-02'), '2026-03-02');
  assert.equal(week('2026-03-08'), '2026-03-02');
  assert.equal(week('2026-03-09', { weekStart: 'monday' }), '2026-03-09');
});

// > With `{ weekStart: 'sunday' }` they start on Sunday
test('a week can run from Sunday to Saturday', () => {
  assert.equal(week('2026-03-08', { weekStart: 'sunday' }), '2026-03-08');
  assert.equal(week('2026-03-07', { weekStart: 'sunday' }), '2026-03-01');
  assert.equal(week('2026-03-09', { weekStart: 'sunday' }), '2026-03-08');
});

// > Any other `weekStart` throws a `RangeError`.
test('refuses another first day', () => {
  assert.throws(() => totalsByWeek([on('2026-03-02')], { weekStart: 'friday' }), RangeError);
});

// > A week can run across the end of a month or a year: 2027-01-01 is in the week `2026-12-28`.
test('runs across the end of a year', () => {
  assert.deepEqual(totalsByWeek([on('2027-01-01', 10), on('2026-12-31', 20)]), [{ week: '2026-12-28', minutes: 30 }]);
  assert.equal(week('2028-03-01'), '2028-02-28');
});

// > Weeks without entries are left out.
test('leaves out empty weeks', () => {
  assert.deepEqual(totalsByWeek([on('2026-03-02'), on('2026-03-30')]).map((w) => w.week), ['2026-03-02', '2026-03-30']);
});

// > The result is the same in every time zone of the computer.
test('does not depend on the time zone', () => {
  const before = process.env.TZ;
  try {
    for (const zone of ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'America/New_York', 'Europe/Berlin']) {
      process.env.TZ = zone;
      assert.equal(week('2026-03-08'), '2026-03-02', zone);
      assert.equal(week('2026-03-30'), '2026-03-30', zone);
      assert.equal(week('2026-11-02'), '2026-11-02', zone);
    }
  } finally {
    if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
  }
});
