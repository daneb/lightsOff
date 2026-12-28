import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEntries, totalsByTag } from '../src/index.js';

const entry = (note, minutes = 60) => ({ date: '2026-03-02', start: '09:00', end: '10:00', minutes, project: 'Acme', note });
const tags = (note) => totalsByTag([entry(note)]).map((t) => t.tag);

// > It returns `{ tag, minutes }` objects, largest first, and tags with equal minutes in alphabetical order.
test('adds up tags, largest first', () => {
  assert.deepEqual(totalsByTag([entry('One #ops', 30), entry('Two #bug', 45), entry('Three #ops', 30), entry('Four #art', 45)]), [
    { tag: 'ops', minutes: 60 },
    { tag: 'art', minutes: 45 },
    { tag: 'bug', minutes: 45 },
  ]);
});

// > A tag is a `#` followed by one or more letters, digits, `-` or `_`. It is returned without the `#`.
test('knows which characters belong to a tag', () => {
  assert.deepEqual(tags('Fix #on-call_2.'), ['on-call_2']);
  assert.deepEqual(tags('#first and #2'), ['2', 'first']);
  assert.deepEqual(tags('Pick a # and go'), []);
});

// > A `#` in the middle of a word doesn't start a tag, so `issue#12` has none. After a space, a bracket or a comma it does.
test('ignores a # inside a word', () => {
  assert.deepEqual(tags('See issue#12'), []);
  assert.deepEqual(tags('Fix it (#bug,#urgent)'), ['bug', 'urgent']);
});

// > `#Bug` and `#bug` are the same tag, returned in lower case.
test('ignores upper and lower case', () => {
  assert.deepEqual(totalsByTag([entry('One #Bug', 10), entry('Two #bug', 5)]), [{ tag: 'bug', minutes: 15 }]);
});

// > An entry with several tags counts in full for each of them, but only once for a tag it repeats.
test('counts an entry once for each of its tags', () => {
  assert.deepEqual(totalsByTag([entry('Fix #bug #urgent #BUG', 20)]), [{ tag: 'bug', minutes: 20 }, { tag: 'urgent', minutes: 20 }]);
});

// > Entries without tags are left out.
test('leaves out entries without tags', () => {
  assert.deepEqual(totalsByTag([entry('Lunch'), entry('')]), []);
});

// > Entries keep their notes, and `parseEntries` returns the same as now.
test('leaves the entries alone', () => {
  const entries = parseEntries('2026-03-02 09:00-10:00 Acme: Fix #bug');
  totalsByTag(entries);
  assert.deepEqual(entries, [entry('Fix #bug')]);
});
