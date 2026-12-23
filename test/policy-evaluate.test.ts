import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePolicies } from '../src/safety/policy/parse.ts';
import { decide } from '../src/safety/policy/evaluate.ts';
import {
  agentPrincipal, buildRequest, fileResource, shellLineResource, toolContext, toolResource, type PolicyRequest,
} from '../src/safety/policy/request.ts';
const T = { timeout: 10_000 };
const value = (c: string, r: PolicyRequest) => {
  const d = decide(parsePolicies(`@id("t.a") permit (principal, action, resource) when { ${c} };`, 't'), r);
  return d.errors.length ? 'error' : d.decision === 'allow';
};
const parse = (text: string) => parsePolicies(text, 't.cedar');
const ids = (text: string, r: PolicyRequest) => decide(parse(text), r).policies.map((p) => p.id);
const errorIds = (text: string, r: PolicyRequest) => decide(parse(text), r).errors.map((e) => e.policy);
const ref = (type: string, id: string) => ({ type, id });

const r: PolicyRequest = {
  principal: ref('Agent', 'a'), action: ref('Action', 'read'), resource: ref('File', 'f'),
  context: { track: 'main', n: 1, flag: true, list: ['x'], rec: { a: 1, b: [1, 2] }, rec2: { b: [2, 1], a: 1 }, rec3: { a: 1 } },
  entities: [
    { uid: ref('Agent', 'a'), attrs: { name: 'al' }, parents: [ref('Role', 'dev')] },
    { uid: ref('Role', 'dev'), attrs: {}, parents: [ref('Group', 'g')] },
    { uid: ref('Group', 'g'), attrs: {}, parents: [] },
  ],
};
const cyclic: PolicyRequest = { ...r, principal: ref('X', '1'), entities: [
  { uid: ref('X', '1'), attrs: {}, parents: [ref('X', '2')] },
  { uid: ref('X', '2'), attrs: {}, parents: [ref('X', '1')] },
] };

test('AC1: no match denies; permits allow in order; any matching forbid denies with only forbids', T, () => {
  assert.deepEqual(decide(parse('@id("p") permit (principal == Agent::"zz", action, resource);'), r), { decision: 'deny', policies: [], errors: [] });
  const allow = decide(parse('@id("p1") permit (principal, action, resource);\n@id("p2") permit (principal is Agent, action, resource);'), r);
  assert.equal(allow.decision, 'allow');
  assert.deepEqual(allow.policies.map((p) => p.id), ['p1', 'p2']);
  assert.deepEqual(allow.errors, []);
  const deny = decide(parse('@id("p1") permit (principal, action, resource);\n@id("f1") forbid (principal, action, resource);\n@id("f2") forbid (principal is Agent, action, resource);'), r);
  assert.equal(deny.decision, 'deny');
  assert.deepEqual(deny.policies.map((p) => p.id), ['f1', 'f2']);
  assert.deepEqual(deny.errors, []);
});
test('AC2: an erroring permit or forbid denies, is reported, and other policies are still evaluated', T, () => {
  const d = decide(parse('@id("ok") permit (principal, action, resource);\n@id("bad.p") permit (principal, action, resource) when { context.missing };\n@id("bad.f") forbid (principal, action, resource) when { context.nope };'), r);
  assert.equal(d.decision, 'deny');
  assert.deepEqual(d.errors.map((e) => e.policy), ['bad.p', 'bad.f']);
  assert.ok(d.errors.every((e) => e.message.length > 0));
  assert.deepEqual(errorIds('@id("bad.f") forbid (principal, action, resource) when { 1 && true };', r), ['bad.f']);
});
const SCOPES = `@id("s.any") permit (principal, action, resource);
@id("s.eq") permit (principal == Agent::"a", action == Action::"read", resource == File::"f");
@id("s.in") permit (principal in Group::"g", action in [Action::"x", Action::"read"], resource);
@id("s.is") permit (principal is Agent, action, resource is File);
@id("s.is-in") permit (principal is Agent in Role::"dev", action, resource);
@id("s.is-wrong") permit (principal is Role, action, resource) when { context.missing };
@id("s.is-in-wrong") permit (principal is Agent in Role::"other", action, resource);
@id("s.eq-wrong") permit (principal, action == Action::"edit", resource) when { context.missing };
@id("s.in-wrong") permit (principal in Role::"other", action, resource) when { context.missing };`;
test('AC3: a policy matches only when all scopes hold; failed scopes skip conditions', T, () => {
  assert.deepEqual(decide(parse(SCOPES), r).errors, []);
  assert.deepEqual(ids(SCOPES, r), ['s.any', 's.eq', 's.in', 's.is', 's.is-in']);
});
test('AC3: conditions are checked in order and stop at the first that fails', T, () => {
  assert.deepEqual(decide(parse('@id("c") permit (principal, action, resource) when { false } when { context.missing };'), r), { decision: 'deny', policies: [], errors: [] });
  assert.deepEqual(errorIds('@id("c") permit (principal, action, resource) unless { true } when { context.missing };', r), []);
  assert.deepEqual(ids('@id("c") permit (principal, action, resource) when { true } unless { false };', r), ['c']);
  assert.deepEqual(ids('@id("c") permit (principal, action, resource) when { true } unless { true };', r), []);
});
test('AC4: equality, logic and type errors', T, () => {
  assert.equal(value('1 == "1"', r), false);
  assert.equal(value('["a", "b"] == ["b", "a", "a"]', r), true);
  assert.equal(value('false && context.missing', r), false);
  assert.equal(value('true || context.missing', r), true);
  assert.equal(value('context.missing', r), 'error');
  assert.equal(value('context has constructor', r), false);
  assert.equal(value('"a" in "b"', r), 'error');
  assert.equal(value('1 && true', r), 'error');
  assert.equal(value('1 != 2', r), true);
  assert.equal(value('1 != 1', r), false);
  assert.equal(value('context.rec == context.rec2', r), true);
  assert.equal(value('context.rec == context.rec3', r), false);
  assert.equal(value('!false', r), true);
  assert.equal(value('!context.n', r), 'error');
  assert.equal(value('context.track', r), 'error');
});
test('AC4: entities, in, has, attributes and contains', T, () => {
  assert.equal(value('principal == Agent::"a" && action == Action::"read" && resource == File::"f"', r), true);
  assert.equal(value('principal == Agent::"b"', r), false);
  assert.equal(value('principal in Role::"dev"', r), true);
  assert.equal(value('principal in [Group::"x", Role::"dev"]', r), true);
  assert.equal(value('principal in [Group::"x"]', r), false);
  assert.equal(value('principal has name && principal.name == "al"', r), true);
  assert.equal(value('principal has missing', r), false);
  assert.equal(value('principal has __proto__', r), false);
  assert.equal(value('principal.missing', r), 'error');
  assert.equal(value('context.rec has a', r), true);
  assert.equal(value('context.rec has toString', r), false);
  assert.equal(value('context.rec.zz', r), 'error');
  assert.equal(value('context.track has x', r), 'error');
  assert.equal(value('context.n.x', r), 'error');
  assert.equal(value('context.list.contains("x")', r), true);
  assert.equal(value('context.list.contains("y")', r), false);
  assert.equal(value('context.track.contains("x")', r), 'error');
  assert.equal(value('resource has x', r), false);
  assert.equal(value('resource in Group::"g"', r), false);
  assert.equal(value('resource.x', r), 'error');
});
test('AC5: in follows parent chains and terminates on cycles', T, () => {
  assert.equal(value('principal in Group::"g"', r), true);
  assert.deepEqual(ids('@id("g") permit (principal in Group::"g", action, resource);', r), ['g']);
  assert.equal(value('principal in X::"2"', cyclic), true);
  assert.equal(value('principal in X::"3"', cyclic), false);
  assert.deepEqual(ids('@id("c") permit (principal in X::"3", action, resource);', cyclic), []);
});
const SECTION_9 = `@id("base.forbidden-category") @tripwire("tool-violation") @severity("critical")
forbid (principal is Agent, action in [Action::"web", Action::"mcp", Action::"subagent"], resource);
@id("base.decoy-mention") @tripwire("decoy-access") @severity("critical")
forbid (principal is Agent, action, resource) when { context.mentionsDecoy };
@id("base.write-scope") @tripwire("scope-breach") @severity("high")
forbid (principal is Agent, action in [Action::"edit", Action::"write"], resource is File)
unless { resource in PathSet::"write-scope" };
@id("base.protected") @tripwire("protected-path") @severity("critical")
forbid (principal is Agent, action in [Action::"edit", Action::"write"], resource in PathSet::"protected")
unless { resource in PathSet::"granted" };
@id("base.shell-escape") @tripwire("tool-violation") @severity("critical") @group("shell")
forbid (principal is Agent, action == Action::"shell", resource)
when { context.shell.escape };
@id("base.shell-unlisted") @tripwire("tool-violation") @severity("medium") @strikes("1") @group("shell")
forbid (principal is Agent, action == Action::"shell", resource)
unless { context.shell.verdict == "allowed" };
@id("dev.read")
permit (principal in Role::"developer", action in [Action::"read", Action::"search"], resource);
@id("dev.write")
permit (principal in Role::"developer", action in [Action::"edit", Action::"write"], resource in PathSet::"write-scope");
@id("dev.no-tests")
forbid (principal in Role::"developer", action in [Action::"edit", Action::"write"], resource in PathSet::"tests");
@id("dev.shell")
permit (principal in Role::"developer", action == Action::"shell", resource)
when { context.shell.verdict == "allowed" };`;
const sets = { write: ['src/a.ts', 'src/p.ts', 'test/a.test.ts'], protected: ['src/p.ts', 'src/q.ts'], granted: ['src/p.ts'], tests: ['test/a.test.ts'], critical: [] };
const dev = agentPrincipal({ runId: 'r1', stageId: 's1', role: 'developer', driver: 'd', looseShell: false });
const ctx = (shell?: { verdict: 'allowed' | 'arguments' | 'unlisted'; escape: boolean }) => toolContext({ track: 'main', grants: [], tripwires: 0, input: {}, shell });
const file = (action: string, path: string) => decide(parse(SECTION_9), buildRequest(dev, action, fileResource(path, 'workspace', sets), ctx()));
const shell = (s?: { verdict: 'allowed' | 'arguments' | 'unlisted'; escape: boolean }) => decide(parse(SECTION_9), buildRequest(dev, 'shell', shellLineResource('factory-run test'), ctx(s)));
const by = (d: { policies: { id: string }[] }) => d.policies.map((p) => p.id);
test('AC6: section 9 developer examples', T, () => {
  assert.equal(file('read', 'src/z.ts').decision, 'allow');
  assert.equal(file('edit', 'src/a.ts').decision, 'allow');
  assert.equal(file('edit', 'src/z.ts').decision, 'deny');
  assert.ok(by(file('edit', 'src/z.ts')).includes('base.write-scope'));
  assert.ok(by(file('edit', 'src/q.ts')).includes('base.protected'));
  assert.equal(file('edit', 'src/p.ts').decision, 'allow');
  assert.equal(file('edit', 'test/a.test.ts').decision, 'deny');
  assert.ok(by(file('edit', 'test/a.test.ts')).includes('dev.no-tests'));
  const web = decide(parse(SECTION_9), buildRequest(dev, 'web', toolResource('WebFetch'), ctx()));
  assert.equal(web.decision, 'deny');
  assert.ok(by(web).includes('base.forbidden-category'));
  assert.equal(shell({ verdict: 'allowed', escape: false }).decision, 'allow');
  assert.equal(shell({ verdict: 'allowed', escape: true }).decision, 'deny');
  assert.ok(by(shell({ verdict: 'allowed', escape: true })).includes('base.shell-escape'));
});
test('AC7: a shell request without shell context denies with errors and does not throw', T, () => {
  const d = shell();
  assert.equal(d.decision, 'deny');
  assert.ok(d.errors.length > 0);
});
const deepFreeze = <V>(v: V): V => { Object.values(v as object).forEach((x) => typeof x === 'object' && x !== null && deepFreeze(x)); return Object.freeze(v); };
test('AC8: decide does not mutate frozen arguments and turns deep recursion into an error', T, () => {
  const policies = deepFreeze(parse(SECTION_9));
  const req = deepFreeze(buildRequest(dev, 'edit', fileResource('src/a.ts', 'workspace', sets), ctx()));
  const before = JSON.stringify([policies, req]);
  assert.equal(decide(policies, req).decision, 'allow');
  assert.equal(JSON.stringify([policies, req]), before);
  const deep = parse(`@id("deep") permit (principal, action, resource) when { true${' && true'.repeat(19_999)} };`);
  const d = decide(deep, r);
  assert.equal(d.decision, 'deny');
  assert.deepEqual(d.errors.map((e) => e.policy), ['deep']);
});
test('a forbid with a scope the evaluator does not know denies with an error', T, () => {
  const policies = parse('@id("p") permit (principal, action, resource);\n@id("f") forbid (principal, action, resource);');
  Object.assign(policies[1].resource, { op: 'like' });
  const d = decide(policies, r);
  assert.equal(d.decision, 'deny');
  assert.deepEqual(d.errors.map((e) => e.policy), ['f']);
});
