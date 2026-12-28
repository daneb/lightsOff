import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { traceable, spentUsd } from '../src/benchmark/trace.ts';

type Ev = Pick<LedgerEvent, 'type' | 'payload'>;
const T = { timeout: 10_000 };
const ev = (type: string, payload: Record<string, unknown>): Ev => ({ type, payload });
const ok = (_hash: string): string => 'blob';

const out = (stageId: string, extra: Record<string, unknown> = { output: { text: 'hi' } }) =>
  ev('agent.output', { stageId, ...extra });
const contract = (stageId: string) => ev('contract.issued', { stageId });
const context = (stageId: string, contextHash = `ctx-${stageId}`) => ev('context.provided', { stageId, contextHash });
const gate = (stageId: string) => ev('gate.evaluated', { stageId });
const turn = (stageId: string): Ev[] => [contract(stageId), context(stageId), out(stageId), gate(stageId)];

const deepFreeze = <V>(v: V): V => {
  if (v && typeof v === 'object') {
    Object.values(v as object).forEach(deepFreeze);
    Object.freeze(v);
  }
  return v;
};

// AC1
test('traceable is true when the turn has contract, context and gate events', T, () => {
  assert.equal(traceable(turn('s1'), ok), true);
});

test('traceable is false when the turn lacks contract.issued', T, () => {
  assert.equal(traceable([context('s1'), out('s1'), gate('s1')], ok), false);
});

test('traceable is false when the turn lacks context.provided', T, () => {
  assert.equal(traceable([contract('s1'), out('s1'), gate('s1')], ok), false);
});

test('traceable is false when the turn lacks gate.evaluated', T, () => {
  assert.equal(traceable([contract('s1'), context('s1'), out('s1')], ok), false);
});

test('traceable is false when one of two turns is incomplete', T, () => {
  assert.equal(traceable([...turn('s1'), contract('s2'), context('s2'), out('s2')], ok), false);
});

test('traceable does not count events from another stageId for a turn', T, () => {
  assert.equal(traceable([contract('s1'), context('s1'), out('s1'), gate('s2')], ok), false);
});

// AC2
test('traceable reads the contextHash of every context.provided event of a turn', T, () => {
  const seen: string[] = [];
  const spy = (hash: string): string => {
    seen.push(hash);
    return 'blob';
  };
  const events = [contract('s1'), context('s1', 'h1'), context('s1', 'h2'), out('s1'), gate('s1')];
  assert.equal(traceable(events, spy), true);
  assert.deepEqual([...seen].sort(), ['h1', 'h2']);
});

test('traceable returns false and does not throw when read throws', T, () => {
  const failing = (hash: string): string => {
    if (hash === 'h2') throw new Error('missing blob');
    return 'blob';
  };
  const events = [...turn('s1'), contract('s2'), context('s2', 'h2'), out('s2'), gate('s2')];
  assert.equal(traceable(events, failing), false);
});

// AC3
test('traceable accepts a turn with a null output', T, () => {
  assert.equal(traceable([contract('s1'), context('s1'), out('s1', { output: null }), gate('s1')], ok), true);
});

test('traceable is false when a turn has no output key', T, () => {
  assert.equal(traceable([contract('s1'), context('s1'), out('s1', {}), gate('s1')], ok), false);
});

// AC4
test('traceable is false for an empty list', T, () => {
  assert.equal(traceable([], ok), false);
});

test('traceable is false when there is no agent.output event', T, () => {
  assert.equal(traceable([contract('s1'), context('s1'), gate('s1')], ok), false);
});

test('traceable ignores a stage that has no turn', T, () => {
  assert.equal(traceable([...turn('s1'), gate('integrator')], ok), true);
});

// AC5
test('spentUsd of an empty list is 0', T, () => {
  assert.equal(spentUsd([]), 0);
});

test('spentUsd adds up costUsd of turns', T, () => {
  const events = [out('s1', { output: null, usage: { costUsd: 0.5 } }), out('s2', { output: null, usage: { costUsd: 0.25 } })];
  assert.equal(spentUsd(events), 0.75);
});

test('spentUsd ignores costs on non-turn events', T, () => {
  const events = [out('s1', { output: null, usage: { costUsd: 1 } }), ev('gate.evaluated', { stageId: 's1', usage: { costUsd: 5 } })];
  assert.equal(spentUsd(events), 1);
});

test('spentUsd counts a turn without usage as 0', T, () => {
  assert.equal(spentUsd([out('s1', { output: null, usage: { costUsd: 2 } }), out('s2', { output: null })]), 2);
});

test('spentUsd counts a turn with usage but no costUsd as 0', T, () => {
  assert.equal(spentUsd([out('s1', { output: null, usage: {} })]), 0);
});

test('spentUsd does not round the sum', T, () => {
  const events = [out('s1', { output: null, usage: { costUsd: 0.1 } }), out('s2', { output: null, usage: { costUsd: 0.2 } })];
  assert.equal(spentUsd(events), 0.1 + 0.2);
});

// AC6
test('traceable and spentUsd do not change their input', T, () => {
  const events = [...turn('s1'), out('s2', { output: { a: 1 }, usage: { costUsd: 1 } }), context('s2'), contract('s2'), gate('s2')];
  const before = structuredClone(events);
  traceable(events, ok);
  spentUsd(events);
  assert.deepEqual(events, before);
});

test('traceable and spentUsd work on deep-frozen input', T, () => {
  const events = deepFreeze([...turn('s1'), out('s2', { output: null, usage: { costUsd: 1 } }), context('s2'), contract('s2'), gate('s2')]);
  assert.equal(traceable(events, ok), true);
  assert.equal(spentUsd(events), 1);
});
