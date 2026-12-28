import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderReport, totalsByProject } from '../src/index.js';

const entry = (project, minutes) => ({ date: '2026-03-02', start: '09:00', end: '10:00', minutes, project, note: '' });
const names = (entries) => totalsByProject(entries).map((t) => t.project);

// > puts projects with equal minutes in alphabetical order
test('sorts equal totals by name', () => {
  assert.deepEqual(names([entry('Globex', 60), entry('Acme', 60), entry('Initech', 60)]), ['Acme', 'Globex', 'Initech']);
});

// > The largest total still comes first.
test('still puts the largest first', () => {
  assert.deepEqual(names([entry('Acme', 30), entry('Globex', 60), entry('Zeta', 90), entry('Beta', 60)]), ['Zeta', 'Beta', 'Globex', 'Acme']);
});

// > The result doesn't depend on the order of the entries.
test('compares totals, not single entries', () => {
  const entries = [entry('Globex', 45), entry('Acme', 30), entry('Globex', 15), entry('Acme', 30)];
  assert.deepEqual(totalsByProject(entries), [{ project: 'Acme', minutes: 60 }, { project: 'Globex', minutes: 60 }]);
  assert.deepEqual(totalsByProject(entries.toReversed()), totalsByProject(entries));
});

// > The same goes for `renderReport`.
test('renders the same report either way', () => {
  const entries = [entry('Globex', 60), entry('Acme', 60)];
  assert.equal(renderReport(entries), 'Acme    1h\nGlobex  1h\nTotal   2h');
  assert.equal(renderReport(entries.toReversed()), renderReport(entries));
});
