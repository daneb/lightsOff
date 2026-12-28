import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pickerView, type PickerStatus } from '../web/src/picker.ts';
import { stopText, stopTitle } from '../web/src/stop.ts';

const T = { timeout: 10_000 };
const view = (o: Partial<PickerStatus> = {}, repoId = 'app') => pickerView({ on: ['app'], label: 'ready', paused: false, ...o }, repoId, 'noon');
const at = '2026-06-01T12:00:00.000Z';
test('AC1: the page says that automatic start is off for a repo, and how to turn it on', T, () => {
  const off = { title: 'Automatic start is off.', text: 'To let the factory start this repository\'s issues labelled "ready" by itself, set picker.repos["lib"] to true in factory.config.json and restart the server.' };
  assert.deepEqual(view({}, 'lib'), off);
  assert.deepEqual(view({ paused: true, last: { at, wait: 'x' } }, 'lib'), off);
});
test('AC2: the page says what automatic start does, with the button that fits', T, () => {
  assert.deepEqual(view(), { title: 'Automatic start is on.', text: 'It looks for open issues labelled "ready" every few minutes.', action: 'pause' });
  assert.deepEqual(view({ last: { at, started: 'wk1', issue: 5 } }), { title: 'Automatic start is on.', text: 'Issue #5 was started at noon.', action: 'pause', workId: 'wk1' });
  assert.deepEqual(view({ last: { at, continued: 'run_1' } }), { title: 'Automatic start is on.', text: 'Work that a restart cut off was continued at noon.', action: 'pause' });
  assert.deepEqual(view({ last: { at, wait: 'waiting for a person: 3' } }), { title: 'Automatic start is waiting.', text: 'Since noon: waiting for a person: 3.', action: 'pause' });
  assert.deepEqual(view({ paused: true, last: { at, wait: 'paused by a person' } }), { title: 'Automatic start is paused.', text: 'No issue starts by itself until you resume it. Work that is already running carries on.', action: 'resume' });
  assert.deepEqual(view({ last: { at, wait: 'failed issues in a row: 2' } }), { title: 'Automatic start has stopped.', text: 'There were too many failed issues in a row: 2. Look at them, then resume.', action: 'resume' });
});
test('AC3: the Backlog page shows it, with a button that posts to the server', T, () => {
  const page = readFileSync(join(import.meta.dirname, '../web/src/views/Backlog.tsx'), 'utf8');
  assert.match(page, /import \{[^}]*\bpickerView\b[^}]*\} from '\.\.\/picker'/);
  assert.match(page, /pickerView\(/);
  assert.match(page, /post\(`\/api\/picker\/\$\{\w+(\.\w+)?\}`\)/);
  assert.match(page, /state\.picker/);
});
test('AC4: a run stopped by a lost connection says so', T, () => {
  assert.equal(stopTitle('offline'), 'Interrupted: the internet connection was lost.');
  assert.equal(stopText('offline', null, at), `The queue was held until ${new Date(at).toLocaleString()}.`);
});
