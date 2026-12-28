import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roundEntries, roundMinutes } from '../src/index.js';

// > minutes that are already a multiple of the step stay as they are, and so do 0 minutes
test('leaves a multiple of the step alone', () => {
  assert.equal(roundMinutes(60, 15, 'up'), 60);
  assert.equal(roundMinutes(15, 15, 'up'), 15);
  assert.equal(roundMinutes(7, 1, 'up'), 7);
  assert.equal(roundMinutes(0, 15, 'up'), 0);
});

// > Any other number of minutes still goes up to the next step.
test('still rounds everything else up', () => {
  assert.equal(roundMinutes(61, 15, 'up'), 75);
  assert.equal(roundMinutes(74, 15, 'up'), 75);
  assert.equal(roundMinutes(1, 15, 'up'), 15);
  assert.equal(roundMinutes(50, 7, 'up'), 56);
});

// > `roundEntries` gives the same results
test('rounds entries the same way', () => {
  const entries = [{ project: 'Acme', minutes: 45 }, { project: 'Acme', minutes: 46 }];
  assert.deepEqual(roundEntries(entries, 15, 'up').map((e) => e.minutes), [45, 60]);
});
