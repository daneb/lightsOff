import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEntries } from '../src/index.js';

const read = (times) => parseEntries(`2026-03-02 ${times} Acme: Call`);

// > Hours go from 00 to 23 and minutes from 00 to 59.
test('refuses hours and minutes that do not exist', () => {
  assert.throws(() => read('24:30-25:00'));
  assert.throws(() => read('24:00-24:00'));
  assert.throws(() => read('09:60-10:00'));
  assert.throws(() => read('99:99-10:00'));
});

// > for the start as well as for the end
test('checks the end too', () => {
  assert.throws(() => read('09:00-24:00'), /"24:00" is not a time/);
  assert.throws(() => read('09:00-10:75'), /"10:75" is not a time/);
});

// > The message names the line and the time, for example `line 3: "24:30" is not a time`.
test('names the line and the time', () => {
  const text = '# Monday\n\n2026-03-02 24:30-01:00 Acme: Call';
  assert.throws(() => parseEntries(text), /line 3: "24:30" is not a time/);
});

// > Every entry with possible times is read as before.
test('still reads the first and last minute of a day', () => {
  assert.equal(read('00:00-23:59')[0].minutes, 1439);
  assert.equal(read('09:00-19:59')[0].minutes, 659);
});
