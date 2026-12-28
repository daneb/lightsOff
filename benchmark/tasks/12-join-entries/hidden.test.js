import { test } from 'node:test';
import assert from 'node:assert/strict';
import { joinEntries, parseEntries } from '../src/index.js';

const join = (text, maxGap = 5) => joinEntries(parseEntries(text), maxGap);

// > It joins entries of the same project on the same date when the gap between them is at most `maxGap` minutes.
test('joins across a short gap only', () => {
  const at = (start) => join(`2026-03-02 09:00-09:30 Acme: Call\n2026-03-02 ${start}-10:00 Acme: Call`).length;
  assert.equal(at('09:34'), 1);
  assert.equal(at('09:35'), 1);
  assert.equal(at('09:36'), 2);
});

// > A joined entry has the `start` of the first and the `end` of the last.
// > the gap isn't counted as work
test('adds up the minutes without the gap', () => {
  assert.deepEqual(join('2026-03-02 09:00-09:30 Acme: Call\n2026-03-02 09:35-10:00 Acme: Mail'), [
    { date: '2026-03-02', start: '09:00', end: '10:00', minutes: 55, project: 'Acme', note: 'Call; Mail' },
  ]);
});

// > More than two entries can be joined into one, as long as each gap is short enough. Entries that touch have a gap of 0.
test('joins a chain of entries', () => {
  const text = '2026-03-02 09:00-09:10 Acme: a\n2026-03-02 09:14-09:20 Acme: b\n2026-03-02 09:24-09:30 Acme: c';
  assert.deepEqual(join(text).map((e) => [e.start, e.end, e.minutes]), [['09:00', '09:30', 22]]);
  assert.equal(join('2026-03-02 09:00-09:10 Acme: a\n2026-03-02 09:10-09:20 Acme: b\n2026-03-02 09:21-09:30 Acme: c', 0).length, 2);
});

// > An entry of another project that starts between two entries keeps them apart.
test('another project keeps entries apart', () => {
  const text = '2026-03-02 09:00-09:30 Acme: a\n2026-03-02 09:30-09:32 Globex: b\n2026-03-02 09:33-10:00 Acme: c';
  assert.deepEqual(join(text).map((e) => e.project), ['Acme', 'Globex', 'Acme']);
});

// > entries of the same project on the same date
test('never joins two dates', () => {
  assert.equal(join('2026-03-02 09:00-09:30 Acme: a\n2026-03-03 09:31-10:00 Acme: b').length, 2);
});

// > The notes are joined with `; `, in order. Empty notes and notes already in the list are left out.
test('joins the notes', () => {
  const text = ['Call', '', 'Mail', 'Call', 'Call back'].map((note, i) => `2026-03-02 09:${i}0-09:${i}9 Acme: ${note}`).join('\n');
  assert.deepEqual(join(text).map((e) => e.note), ['Call; Mail; Call back']);
});

// > The entries can be passed in any order. The result is sorted by date and start.
test('sorts the entries', () => {
  const text = '2026-03-03 08:00-08:30 Acme: d\n2026-03-02 09:33-10:00 Acme: b\n2026-03-02 12:00-12:30 Globex: c\n2026-03-02 09:00-09:30 Acme: a';
  assert.deepEqual(join(text).map((e) => e.note), ['a; b', 'c', 'd']);
});

// > The entries passed in don't change.
test('leaves the entries alone', () => {
  const entries = parseEntries('2026-03-02 09:33-10:00 Acme: b\n2026-03-02 09:00-09:30 Acme: a');
  const before = structuredClone(entries);
  joinEntries(entries, 5);
  assert.deepEqual(entries, before);
});
