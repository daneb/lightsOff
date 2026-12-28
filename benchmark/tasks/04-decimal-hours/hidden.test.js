import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDuration } from '../src/index.js';

const decimal = (minutes) => formatDuration(minutes, { style: 'decimal' });

// > hours, rounded to two decimals, always with both decimals
test('writes decimal hours', () => {
  assert.equal(decimal(90), '1.50');
  assert.equal(decimal(120), '2.00');
  assert.equal(decimal(0), '0.00');
  assert.equal(decimal(50), '0.83');
  assert.equal(decimal(5), '0.08');
  assert.equal(decimal(100), '1.67');
  assert.equal(decimal(60_000), '1000.00');
});

// > Without the second argument, or with `{ style: 'clock' }`, the result is the same as now
test('keeps the clock style as the default', () => {
  assert.equal(formatDuration(90), '1h 30m');
  assert.equal(formatDuration(90, { style: 'clock' }), '1h 30m');
  assert.equal(formatDuration(5, { style: 'clock' }), '5m');
});

// > Any other style throws a `RangeError`.
test('refuses another style', () => {
  assert.throws(() => formatDuration(90, { style: 'roman' }), RangeError);
});
