import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePolicies } from '../src/safety/policy/parse.ts';
import { decide } from '../src/safety/policy/evaluate.ts';
import type { PolicyRequest } from '../src/safety/policy/request.ts';
import { tripsOf } from '../src/safety/policy/trips.ts';

const T = { timeout: 10_000 };
const ref = (type: string, id: string) => ({ type, id });
const request: PolicyRequest = {
  principal: ref('Agent', 'a'), action: ref('Action', 'shell'), resource: ref('ShellLine', 'l'),
  context: {}, entities: [],
};
const parse = (text: string) => parsePolicies(text, 't.cedar');
const decisionOf = (text: string) => decide(parse(text), request);

const A = '@id("t.a")\nforbid (principal, action, resource);';
const B = '@id("t.b") @tripwire("scope-breach") @severity("high") @strikes("2")\nforbid (principal, action, resource);';
const C = '@id("t.c") @tripwire("tool-violation") @severity("critical") @final("true")\nforbid (principal, action, resource);';
const D = '@id("t.d") @tripwire("protected-path") @severity("medium")\nforbid (principal, action, resource);';

test('trips follow policy order, skip policies without a tripwire, and stop after the first @final', T, () => {
  const trips = tripsOf(decisionOf([A, B, C, D].join('\n')));
  assert.deepStrictEqual(trips, [
    { policy: 't.b', tripwire: 'scope-breach', severity: 'high', strikes: 2 },
    { policy: 't.c', tripwire: 'tool-violation', severity: 'critical', strikes: 0 },
  ]);
});

test('a tripwire policy before the @final one is tripped with 0 strikes when it has no @strikes', T, () => {
  const trips = tripsOf(decisionOf([D, A, B, C].join('\n')));
  assert.deepStrictEqual(trips, [
    { policy: 't.d', tripwire: 'protected-path', severity: 'medium', strikes: 0 },
    { policy: 't.b', tripwire: 'scope-breach', severity: 'high', strikes: 2 },
    { policy: 't.c', tripwire: 'tool-violation', severity: 'critical', strikes: 0 },
  ]);
});

test('an allow decision yields no trips', T, () => {
  const decision = decisionOf('@id("t.p") permit (principal, action, resource);');
  assert.equal(decision.decision, 'allow');
  assert.deepStrictEqual(tripsOf(decision), []);
});

test('a denial because no policy matched yields no trips', T, () => {
  const decision = decisionOf('@id("t.p") permit (principal == Agent::"zz", action, resource);');
  assert.deepStrictEqual(decision, { decision: 'deny', policies: [], errors: [] });
  assert.deepStrictEqual(tripsOf(decision), []);
});

test('a denial that only has errors yields no trips', T, () => {
  const decision = decisionOf('@id("t.p") permit (principal, action, resource) when { context.missing };');
  assert.equal(decision.decision, 'deny');
  assert.equal(decision.errors.length, 1);
  assert.deepStrictEqual(tripsOf(decision), []);
});

test('tripsOf does not change the decision it is given', T, () => {
  const decision = decide([...parse([D, A, B, C].join('\n')),
    ...parse('@id("t.e") forbid (principal, action, resource) when { context.missing };')], request);
  const before = structuredClone(decision);
  assert.equal(tripsOf(decision).length, 3);
  assert.deepStrictEqual(decision, before);
});
