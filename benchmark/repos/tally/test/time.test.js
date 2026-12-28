import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDuration, roundEntries, roundMinutes } from '../src/index.js';

test('formats durations', () => {
  assert.equal(formatDuration(90), '1h 30m');
  assert.equal(formatDuration(120), '2h');
  assert.equal(formatDuration(5), '5m');
  assert.equal(formatDuration(0), '0m');
});

test('rounds to the nearest step', () => {
  assert.equal(roundMinutes(67, 15), 60);
  assert.equal(roundMinutes(68, 15), 75);
  assert.equal(roundMinutes(60, 15), 60);
});

test('rounds up and down', () => {
  assert.equal(roundMinutes(61, 15, 'up'), 75);
  assert.equal(roundMinutes(74, 15, 'down'), 60);
});

test('refuses an unknown mode and a step that is not a whole number', () => {
  assert.throws(() => roundMinutes(10, 15, 'sideways'), RangeError);
  assert.throws(() => roundMinutes(10, 0), RangeError);
  assert.throws(() => roundMinutes(10, 7.5), RangeError);
});

test('rounding entries leaves the originals alone', () => {
  const entries = [{ project: 'Acme', minutes: 50 }];
  assert.deepEqual(roundEntries(entries, 15), [{ project: 'Acme', minutes: 45 }]);
  assert.equal(entries[0].minutes, 50);
});
