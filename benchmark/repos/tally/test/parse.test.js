import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEntries } from '../src/index.js';

test('reads an entry', () => {
  assert.deepEqual(parseEntries('2026-03-02 09:00-10:30 Acme: Fix the login page'), [
    { date: '2026-03-02', start: '09:00', end: '10:30', minutes: 90, project: 'Acme', note: 'Fix the login page' },
  ]);
});

test('skips empty lines and comments', () => {
  const text = '# Monday\n\n2026-03-02 09:00-10:00 Acme: One\r\n  # later\n2026-03-02 10:00-10:05 Globex: Two\n';
  assert.deepEqual(parseEntries(text).map((e) => e.note), ['One', 'Two']);
});

test('a note can be empty, and can hold a colon', () => {
  const [a, b] = parseEntries('2026-03-02 09:00-10:00 Acme:\n2026-03-02 10:00-11:00 Acme: Call: budget');
  assert.equal(a.note, '');
  assert.equal(b.note, 'Call: budget');
});

test('names the line it cannot read', () => {
  assert.throws(() => parseEntries('2026-03-02 09:00-10:00 Acme: One\nlunch'), /line 2: can't read "lunch"/);
});
