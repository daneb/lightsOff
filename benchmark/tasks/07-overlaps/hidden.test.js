import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findOverlaps } from '../src/index.js';

const entry = (date, start, end, minutes, project = 'Acme', note = '') => ({ date, start, end, minutes, project, note });
const label = (pairs) => pairs.map(([a, b]) => `${a.note}${b.note}`).sort();

// > one for every two entries that share at least one minute on the same date
test('finds two entries that share time', () => {
  const a = entry('2026-03-02', '09:00', '10:00', 60, 'Acme', 'a');
  const b = entry('2026-03-02', '09:59', '11:00', 61, 'Acme', 'b');
  const c = entry('2026-03-03', '09:00', '10:00', 60, 'Acme', 'c');
  assert.deepEqual(label(findOverlaps([a, b, c])), ['ab']);
  assert.deepEqual(findOverlaps([]), []);
});

// > Two entries that only touch, such as 09:00-10:00 and 10:00-11:00, don't overlap.
test('entries that touch do not overlap', () => {
  assert.deepEqual(findOverlaps([entry('2026-03-02', '09:00', '10:00', 60), entry('2026-03-02', '10:00', '11:00', 60)]), []);
});

// > One entry inside another does count, and so do two entries with the same times. The project makes no difference.
test('finds entries inside others and equal ones', () => {
  const day = entry('2026-03-02', '08:00', '18:00', 600, 'Acme', 'a');
  const first = entry('2026-03-02', '09:00', '09:30', 30, 'Globex', 'b');
  const last = entry('2026-03-02', '16:00', '17:00', 60, 'Globex', 'c');
  assert.deepEqual(label(findOverlaps([day, first, last])), ['ab', 'ac']);
  assert.equal(findOverlaps([first, { ...first }]).length, 1);
});

// > Three entries that all overlap each other give three pairs.
test('gives every pair', () => {
  const three = [entry('2026-03-02', '09:00', '12:00', 180, 'Acme', 'a'), entry('2026-03-02', '10:00', '13:00', 180, 'Acme', 'b'), entry('2026-03-02', '11:00', '14:00', 180, 'Acme', 'c')];
  assert.deepEqual(label(findOverlaps(three)), ['ab', 'ac', 'bc']);
});

// > The entries can be in any order. In each pair, the entry that starts earlier comes first.
test('the order of the entries does not matter', () => {
  const late = entry('2026-03-02', '10:00', '12:00', 120, 'Acme', 'b');
  const early = entry('2026-03-02', '09:00', '11:00', 120, 'Acme', 'a');
  assert.deepEqual(label(findOverlaps([late, entry('2026-03-01', '10:00', '12:00', 120, 'Acme', 'x'), early])), ['ab']);
});

// > The pairs hold the same objects that were passed in, unchanged.
test('returns the objects it was given', () => {
  const list = [entry('2026-03-02', '10:00', '12:00', 120), entry('2026-03-02', '09:00', '11:00', 120)];
  const before = structuredClone(list);
  const [[first, second]] = findOverlaps(list);
  assert.equal(first, list[1]);
  assert.equal(second, list[0]);
  assert.deepEqual(list, before);
});
