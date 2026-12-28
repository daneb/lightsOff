import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toCsv } from '../src/index.js';

const HEADER = 'date,start,end,minutes,project,note\n';
const entry = (values) => ({ date: '2026-03-02', start: '09:00', end: '10:00', minutes: 60, project: 'Acme', note: 'Call', ...values });
const row = (values) => toCsv([entry(values)]).slice(HEADER.length);

// > A value that has a comma, a double quote or a line break (`\n` or `\r`) is put in double quotes.
test('quotes values that would break the row', () => {
  assert.equal(row({ note: 'Call with Ann, Bob' }), '2026-03-02,09:00,10:00,60,Acme,"Call with Ann, Bob"\n');
  assert.equal(row({ note: 'one\ntwo' }), '2026-03-02,09:00,10:00,60,Acme,"one\ntwo"\n');
  assert.equal(row({ note: 'one\rtwo' }), '2026-03-02,09:00,10:00,60,Acme,"one\rtwo"\n');
});

// > A double quote inside such a value is written twice
test('doubles the quotes inside a value', () => {
  assert.equal(row({ note: 'the "big" one' }), '2026-03-02,09:00,10:00,60,Acme,"the ""big"" one"\n');
});

// > This goes for every column, project names included.
test('quotes a project name', () => {
  assert.equal(row({ project: 'Smith, Jones' }), '2026-03-02,09:00,10:00,60,"Smith, Jones",Call\n');
});

// > Every other value is written without quotes, as it is now.
test('leaves other values alone', () => {
  assert.equal(toCsv([entry({ note: "it's fine; really" }), entry({ note: '' })]), `${HEADER}2026-03-02,09:00,10:00,60,Acme,it's fine; really\n2026-03-02,09:00,10:00,60,Acme,\n`);
});
