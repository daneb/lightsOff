import { test } from 'node:test';
import assert from 'node:assert/strict';
import { limitReached, pickIssue, type PickerFacts, type PickerLimits } from '../src/agents/picker.ts';

const T = { timeout: 10_000 };
const limits: PickerLimits = { label: 'ready', maxUsdPerDay: 20, maxWaiting: 3, maxFailuresInARow: 2 };
const facts: PickerFacts = { readOnly: false, held: false, busy: false, spentUsd: 0, waiting: 0, failuresInARow: 0, taken: [] };
const all: PickerFacts = { readOnly: true, held: true, busy: true, spentUsd: 20, waiting: 3, failuresInARow: 2, taken: [] };
const limit = (f: Partial<PickerFacts> = {}, l: Record<string, unknown> = {}) =>
  limitReached({ ...limits, ...l } as PickerLimits, { ...facts, ...f });

test('limitReached is undefined when an issue may start, even with no ready issue', T, () => {
  assert.equal(limit(), undefined);
  assert.equal(limit({ taken: [1, 2], spentUsd: 19.99, waiting: 2, failuresInARow: 1 }), undefined);
});

test('limitReached names an invalid setting before anything else', T, () => {
  assert.equal(limitReached({ ...limits, label: 'factory' }, all), 'the picker setting label is not valid');
  assert.equal(limit({}, { maxWaiting: 0 }), 'the picker setting maxWaiting is not valid');
});

test('limitReached gives the texts in the order read-only, failures, held, busy, waiting, spent', T, () => {
  assert.equal(limit(all), 'the factory is read-only');
  assert.equal(limit({ ...all, readOnly: false }), 'failed issues in a row: 2');
  assert.equal(limit({ ...all, readOnly: false, failuresInARow: 0 }), 'starting work is paused for a usage limit, billing or a sign-in');
  assert.equal(limit({ ...all, readOnly: false, failuresInARow: 0, held: false }), 'a picked issue is still in progress');
  assert.equal(limit({ ...all, readOnly: false, failuresInARow: 0, held: false, busy: false }), 'waiting for a person: 3');
  assert.equal(limit({ spentUsd: 20 }), 'spent $20.00 of $20.00 in the last 24 hours');
});

test('limitReached counts a non-finite amount as over its limit', T, () => {
  assert.equal(limit({ spentUsd: Number.NaN }), 'spent $NaN of $20.00 in the last 24 hours');
});

test('pickIssue waits with exactly the text limitReached gives', T, () => {
  const f = { ...all, readOnly: false, failuresInARow: 0 };
  assert.deepEqual(pickIssue([], limits, f), { wait: limitReached(limits, f) });
});
