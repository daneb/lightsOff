import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedLines, strykerMutants, cosmicRayMutants } from '../src/benchmark/mutation.ts';

const T = { timeout: 10_000 };
const lines = (...l: string[]) => l.join('\n') + '\n';
const head = (path: string) =>
  [`diff --git a/${path} b/${path}`, 'index 1111111..2222222 100644', `--- a/${path}`, `+++ b/${path}`];

// old: a b c d e f g h i  ->  new: a b X Y Z f g h NEW i
const CONTEXT = lines(...head('src/a.js'), '@@ -1,9 +1,10 @@',
  ' a', ' b', '-c', '-d', '-e', '+X', '+Y', '+Z', ' f', ' g', ' h', '+NEW', ' i');
const UNIFIED0 = lines(...head('src/a.js'), '@@ -3,3 +3,3 @@',
  '-c', '-d', '-e', '+X', '+Y', '+Z', '@@ -8,0 +9 @@', '+NEW');

test('changedLines gives inclusive new-file ranges for a diff with context lines', T, () => {
  assert.deepEqual(changedLines(CONTEXT), { 'src/a.js': [[3, 5], [9, 9]] });
});

test('changedLines gives the same ranges for a --unified=0 diff', T, () => {
  assert.deepEqual(changedLines(UNIFIED0), { 'src/a.js': [[3, 5], [9, 9]] });
});

test('changedLines has one key per file and uses the new path of a renamed file', T, () => {
  const diff = CONTEXT + lines('diff --git a/src/old.js b/src/new.js', 'similarity index 90%',
    'rename from src/old.js', 'rename to src/new.js', 'index 3333333..4444444 100644',
    '--- a/src/old.js', '+++ b/src/new.js', '@@ -2 +2 @@', '-x', '+y');
  assert.deepEqual(changedLines(diff), { 'src/a.js': [[3, 5], [9, 9]], 'src/new.js': [[2, 2]] });
});

test('changedLines reads names with a space, which git ends with a tab, and names every object has', T, () => {
  const diff = lines(...head('src/my file.js').slice(0, 3), '+++ b/src/my file.js\t', '@@ -1 +1 @@', '-p', '+q',
    ...head('constructor'), '@@ -1 +1 @@', '-p', '+q');
  assert.deepEqual(changedLines(diff), { 'src/my file.js': [[1, 1]], constructor: [[1, 1]] });
});

test('changedLines returns an empty object for an empty diff', T, () => {
  assert.deepEqual(changedLines(''), {});
});

const DELETED = lines('diff --git a/src/gone.js b/src/gone.js', 'deleted file mode 100644',
  'index 5555555..0000000', '--- a/src/gone.js', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-x', '-y');
const REMOVAL_ONLY = lines(...head('src/b.js'), '@@ -1,3 +1,2 @@', ' a', '-b', ' c');
const NEW_FILE = lines('diff --git a/src/fresh.js b/src/fresh.js', 'new file mode 100644',
  'index 0000000..6666666', '--- /dev/null', '+++ b/src/fresh.js', '@@ -0,0 +1,3 @@', '+x', '+y', '+z');

test('changedLines leaves out deleted and removal-only files and gives a new file all its lines', T, () => {
  assert.deepEqual(changedLines(DELETED + REMOVAL_ONLY + NEW_FILE), { 'src/fresh.js': [[1, 3]] });
});

test('changedLines does not key a deleted file as /dev/null', T, () => {
  assert.deepEqual(changedLines(DELETED), {});
});

test('changedLines treats body lines starting with +++ and --- as ordinary added and removed lines', T, () => {
  const diff = lines(...head('src/c.js'), '@@ -1,3 +1,4 @@',
    ' a', '--- old', '+++ b/src/evil.js', ' b', '+tail') + lines(...head('src/d.js'), '@@ -1 +1 @@', '-p', '+q');
  assert.deepEqual(changedLines(diff), { 'src/c.js': [[2, 2], [4, 4]], 'src/d.js': [[1, 1]] });
});

test('changedLines ignores a no-newline marker after a removed line', T, () => {
  const diff = lines(...head('src/e.js'), '@@ -1,2 +1,2 @@',
    ' a', '-b', '\\ No newline at end of file', '+b');
  assert.deepEqual(changedLines(diff), { 'src/e.js': [[2, 2]] });
});

test('changedLines ignores a no-newline marker after an added line', T, () => {
  const diff = lines(...head('src/e.js'), '@@ -1,2 +1,3 @@',
    ' a', ' b', '+c', '\\ No newline at end of file');
  assert.deepEqual(changedLines(diff), { 'src/e.js': [[3, 3]] });
});

test('changedLines ignores no-newline markers after both the removed and the added line', T, () => {
  const diff = lines(...head('src/e.js'), '@@ -1,2 +1,2 @@',
    ' a', '-b', '\\ No newline at end of file', '+c', '\\ No newline at end of file');
  assert.deepEqual(changedLines(diff), { 'src/e.js': [[2, 2]] });
});

const stryker = (files: Record<string, string[]>) => JSON.stringify({
  files: Object.fromEntries(Object.entries(files).map(([f, s]) => [f, { mutants: s.map((status) => ({ status })) }])),
});

test('strykerMutants counts Killed and Timeout as caught and Survived and NoCoverage in total over all files', T, () => {
  const report = stryker({
    'src/a.js': ['Killed', 'Survived'],
    'src/b.js': ['Timeout', 'NoCoverage', 'CompileError', 'Ignored', 'RuntimeError'],
  });
  assert.deepEqual(strykerMutants(report), { caught: 2, total: 4 });
});

test('strykerMutants counts only-uncounted statuses as zero', T, () => {
  assert.deepEqual(strykerMutants(stryker({ 'src/a.js': ['CompileError', 'Ignored'] })), { caught: 0, total: 0 });
});

test('strykerMutants gives zero counts for a report with no files', T, () => {
  assert.deepEqual(strykerMutants('{"files": {}}'), { caught: 0, total: 0 });
});

test('strykerMutants throws on text that is not JSON', T, () => {
  assert.throws(() => strykerMutants('not json'));
});

const item = { module_path: 'a.py', operator_name: 'core/NumberReplacer', occurrence: 0 };
const cr = (result: unknown) => JSON.stringify([item, result]);
const normal = (test_outcome: string) => cr({ worker_outcome: 'normal', test_outcome, output: '' });

test('cosmicRayMutants counts normal/killed as caught and normal/survived in total only', T, () => {
  const dump = [normal('killed'), normal('survived'), cr({ worker_outcome: 'skipped', test_outcome: null }),
    cr(null), ''].join('\n');
  assert.deepEqual(cosmicRayMutants(dump), { caught: 1, total: 2 });
});

test('cosmicRayMutants ignores other worker outcomes and other test outcomes', T, () => {
  const dump = [cr({ worker_outcome: 'exception', test_outcome: 'killed' }),
    cr({ worker_outcome: 'abnormal', test_outcome: 'survived' }), normal('incompetent'), normal('killed')].join('\n');
  assert.deepEqual(cosmicRayMutants(dump), { caught: 1, total: 1 });
});

test('cosmicRayMutants skips empty and whitespace-only lines', T, () => {
  assert.deepEqual(cosmicRayMutants(`\n${normal('survived')}\n\n  \n${normal('killed')}\n`), { caught: 1, total: 2 });
});

test('cosmicRayMutants gives zero counts for empty text', T, () => {
  assert.deepEqual(cosmicRayMutants(''), { caught: 0, total: 0 });
});

test('cosmicRayMutants throws on a non-empty line that is not JSON', T, () => {
  assert.throws(() => cosmicRayMutants(`${normal('killed')}\noops\n`));
});
