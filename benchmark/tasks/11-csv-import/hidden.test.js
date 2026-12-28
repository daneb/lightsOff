import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromCsv, toCsv } from '../src/index.js';

const entry = (values) => ({ date: '2026-03-02', start: '09:00', end: '10:00', minutes: 60, project: 'Acme', note: 'Call', ...values });
const HEADER = 'date,start,end,minutes,project,note';

// > Entries come back equal, with `minutes` as a number
test('brings plain entries back', () => {
  const entries = [entry(), entry({ note: '', minutes: 0 }), entry({ note: '  two  spaces ' })];
  assert.deepEqual(fromCsv(toCsv(entries)), entries);
});

// > also when a project or a note has commas, double quotes or line breaks
test('brings difficult values back', () => {
  const entries = [
    entry({ note: 'Call with Ann, Bob' }),
    entry({ note: 'the "big" one' }),
    entry({ note: '"' }),
    entry({ note: '","' }),
    entry({ note: 'one\ntwo\n\nthree' }),
    entry({ note: 'one\r\ntwo' }),
    entry({ project: 'Smith, "Jones"', note: 'last' }),
  ];
  assert.deepEqual(fromCsv(toCsv(entries)), entries);
});

// > such a value goes in double quotes, and a double quote inside it is written twice
// > Values that don't need quotes are still written without them.
test('writes quotes only where they are needed', () => {
  assert.equal(toCsv([entry({ note: 'a "b", c' })]), `${HEADER}\n2026-03-02,09:00,10:00,60,Acme,"a ""b"", c"\n`);
});

// > Text with Windows line ends (`\r\n`) and text without a line break at the end can be read.
test('reads other line ends', () => {
  assert.deepEqual(fromCsv(`${HEADER}\r\n2026-03-02,09:00,10:00,60,Acme,Call\r\n2026-03-02,09:00,10:00,60,Acme,"Call"\r\n`), [entry(), entry()]);
  assert.deepEqual(fromCsv(`${HEADER}\n2026-03-02,09:00,10:00,60,Acme,Call`), [entry()]);
  assert.deepEqual(fromCsv(`${HEADER}\n2026-03-02,09:00,10:00,60,Acme,`), [entry({ note: '' })]);
});

// > Text whose first row isn't `date,start,end,minutes,project,note` throws an error.
test('refuses another header', () => {
  assert.throws(() => fromCsv('day,from,to\n2026-03-02,09:00,10:00\n'));
  assert.throws(() => fromCsv('2026-03-02,09:00,10:00,60,Acme,Call\n'));
});

// > Only the header, or no entries, gives an empty array.
test('reads a file without entries', () => {
  assert.deepEqual(fromCsv(toCsv([])), []);
  assert.deepEqual(fromCsv(HEADER), []);
});
