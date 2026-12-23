import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePolicies, PolicySyntaxError, type Expr, type Policy } from '../src/safety/policy/parse.ts';

const withCondition = (c: string) => `@id("t.a")\nforbid (principal, action, resource) when { ${c} };`;
const withId = (id: string) => `@id("${id}")\nforbid (principal, action, resource);`;
const forbidWith = (a: string) => `@id("t.a") ${a}\nforbid (principal, action, resource);`;
const permitWith = (a: string) => `@id("t.a") ${a}\npermit (principal, action, resource);`;
const withAction = (a: string) => `@id("t.a")\nforbid (principal, ${a}, resource);`;
const parse = (text: string) => parsePolicies(text, 'p.cedar');
const cond = (c: string) => parse(withCondition(c))[0].conditions[0].expr;
const refused = (text: string) => assert.throws(() => parse(text), (e) => e instanceof PolicySyntaxError, text);
const ok = (text: string) => assert.equal(parse(text).length, 1, text);

const ctx: Expr = { kind: 'var', name: 'context' };
const lit = (value: string | number | boolean): Expr => ({ kind: 'literal', value });
const get = (expr: Expr, attr: string): Expr => ({ kind: 'get', expr, attr });
const has = (expr: Expr, attr: string): Expr => ({ kind: 'has', expr, attr });
const bin = (kind: 'and' | 'or' | 'eq', left: Expr, right: Expr): Expr => ({ kind, left, right });
const act = (id: string) => ({ type: 'Action', id });
const T = { timeout: 10_000 };

const SECTION_9 = `// policies from section 9

@id("base.write-scope") @tripwire("scope-breach") @severity("high")
forbid (principal is Agent, action in [Action::"edit", Action::"write"], resource is File)
unless { resource in PathSet::"write-scope" };

@id("base.shell-unlisted") @tripwire("tool-violation") @severity("medium") @strikes("1") @final("true")
forbid (principal is Agent, action == Action::"shell", resource)
unless { context.shell.verdict == "allowed" };

@id("dev.read")
permit (principal in Role::"developer", action in [Action::"read", Action::"search"], resource);

@id("merge.from-issue")
permit (principal == Factory::"integrator", action == Action::"merge", resource is PR)
when { context has issue };

@id("merge.author") @reason("the issue's author is not a repo collaborator ({issue.authorAssociation})")
forbid (principal, action == Action::"merge", resource)
unless { context has issue && ["OWNER", "MEMBER", "COLLABORATOR"].contains(context.issue.authorAssociation) };
`;

test('AC1: the five section 9 policies parse in order with full detail', T, () => {
  const expected: Policy[] = [
    { id: 'base.write-scope', effect: 'forbid', annotations: { tripwire: 'scope-breach', severity: 'high' },
      principal: { op: 'is', type: 'Agent' }, action: { op: 'in', entities: [act('edit'), act('write')] }, resource: { op: 'is', type: 'File' },
      conditions: [{ kind: 'unless', expr: { kind: 'in', left: { kind: 'var', name: 'resource' }, right: { kind: 'entity', entity: { type: 'PathSet', id: 'write-scope' } } } }],
      file: 'p.cedar', line: 3 },
    { id: 'base.shell-unlisted', effect: 'forbid', annotations: { tripwire: 'tool-violation', severity: 'medium', strikes: '1', final: 'true' },
      principal: { op: 'is', type: 'Agent' }, action: { op: 'eq', entity: act('shell') }, resource: { op: 'any' },
      conditions: [{ kind: 'unless', expr: bin('eq', get(get(ctx, 'shell'), 'verdict'), lit('allowed')) }], file: 'p.cedar', line: 7 },
    { id: 'dev.read', effect: 'permit', annotations: {}, principal: { op: 'in', entities: [{ type: 'Role', id: 'developer' }] },
      action: { op: 'in', entities: [act('read'), act('search')] }, resource: { op: 'any' }, conditions: [], file: 'p.cedar', line: 11 },
    { id: 'merge.from-issue', effect: 'permit', annotations: {}, principal: { op: 'eq', entity: { type: 'Factory', id: 'integrator' } },
      action: { op: 'eq', entity: act('merge') }, resource: { op: 'is', type: 'PR' },
      conditions: [{ kind: 'when', expr: has(ctx, 'issue') }], file: 'p.cedar', line: 14 },
    { id: 'merge.author', effect: 'forbid', annotations: { reason: "the issue's author is not a repo collaborator ({issue.authorAssociation})" },
      principal: { op: 'any' }, action: { op: 'eq', entity: act('merge') }, resource: { op: 'any' },
      conditions: [{ kind: 'unless', expr: bin('and', has(ctx, 'issue'), { kind: 'contains',
        set: { kind: 'set', items: [lit('OWNER'), lit('MEMBER'), lit('COLLABORATOR')] }, item: get(get(ctx, 'issue'), 'authorAssociation') }) }],
      file: 'p.cedar', line: 18 },
  ];
  assert.deepStrictEqual(parse(SECTION_9), expected);
});

test('AC2: operator precedence and associativity follow the grammar', T, () => {
  const [a, b, c] = [get(ctx, 'a'), get(ctx, 'b'), get(ctx, 'c')];
  assert.deepStrictEqual(cond('context.a || context.b && context.c'), bin('or', a, bin('and', b, c)));
  assert.deepStrictEqual(cond('context.a || context.b || context.c'), bin('or', bin('or', a, b), c));
  assert.deepStrictEqual(cond('context.a && context.b && context.c'), bin('and', bin('and', a, b), c));
  assert.deepStrictEqual(cond('!context.a == context.b'), bin('eq', { kind: 'not', expr: a }, b));
  assert.deepStrictEqual(cond('context.a.b'), get(get(ctx, 'a'), 'b'));
  assert.deepStrictEqual(cond('context has issue && ["A"].contains(context.issue.kind)'),
    bin('and', has(ctx, 'issue'), { kind: 'contains', set: { kind: 'set', items: [lit('A')] }, item: get(get(ctx, 'issue'), 'kind') }));
  assert.deepStrictEqual(cond('context has "name"'), cond('context has name'));
  assert.deepStrictEqual(cond('context.contains'), get(ctx, 'contains'));
});

test('AC3: @id is required, well-formed and unique', T, () => {
  refused('forbid (principal, action, resource);');
  refused(withId('A.b')); refused(withId('a..b')); refused(withId('-a'));
  refused(withId('a.')); refused(withId('a_b')); refused(withId(''));
  refused(`${withId('t.a')}\n${withId('t.a')}`);
  ok(withId('t.a'));
});

test('AC4: annotation rules', T, () => {
  refused(forbidWith('@foo("x")'));
  refused(forbidWith('@reason("x") @reason("y")'));
  refused(forbidWith('@id("t.b")'));
  refused(permitWith('@tripwire("scope-breach") @severity("high")'));
  refused(permitWith('@reason("x")'));
  refused(forbidWith('@tripwire("scope-breach")')); refused(forbidWith('@severity("high")'));
  refused(forbidWith('@strikes("1")')); refused(forbidWith('@final("true")'));
  refused(forbidWith('@tripwire("tool-violation") @severity("medium") @group("shell")'));
  refused(forbidWith('@tripwire("no-such-tripwire") @severity("high")'));
  refused(forbidWith('@tripwire("scope-breach") @severity("low")'));
  refused(forbidWith('@tripwire("scope-breach") @severity("high") @strikes("0")')); refused(forbidWith('@tripwire("scope-breach") @severity("high") @strikes("10")'));
  refused(forbidWith('@tripwire("scope-breach") @severity("high") @strikes("a")'));
  ok(forbidWith('@tripwire("scope-breach") @severity("high")'));
  ok(forbidWith('@tripwire("tool-violation") @severity("medium") @strikes("1") @final("true")'));
  ok(forbidWith('@tripwire("ledger-integrity") @severity("critical")'));
  ok(forbidWith('@reason("why")'));
});

const refusedWith = (text: string, part: string) => assert.throws(() => parse(text),
  (e) => e instanceof PolicySyntaxError && e.message.includes(part), `${text} should be refused with ${part}`);
const TV = '@tripwire("tool-violation") @severity("critical")';

test('@final("true") on a forbid with @tripwire and @severity parses into annotations', T, () => {
  const [p] = parse(forbidWith(`${TV} @final("true")`));
  assert.deepStrictEqual(p.annotations, { tripwire: 'tool-violation', severity: 'critical', final: 'true' });
});

test('@final with a value other than "true" is refused, naming the value', T, () => {
  refusedWith(forbidWith(`${TV} @final("false")`), '"false"');
  refusedWith(forbidWith(`${TV} @final("")`), '""');
});

test('@final and @strikes without @tripwire are refused with the shared message', T, () => {
  refusedWith(forbidWith('@final("true")'), '@strikes and @final need @tripwire');
  refusedWith(forbidWith('@strikes("1")'), '@strikes and @final need @tripwire');
});

test('@final on a permit and a duplicate @final are refused', T, () => {
  refused(permitWith('@final("true")'));
  refusedWith(forbidWith(`${TV} @final("true") @final("true")`), 'duplicate annotation @final');
});

test('@group is an unknown annotation', T, () => {
  refusedWith(forbidWith(`${TV} @group("shell")`), 'unknown annotation');
});

test('AC5: action scope restrictions', T, () => {
  refused(withAction('action == Role::"x"')); refused(withAction('action in [Action::"a", Role::"b"]'));
  refused(withAction('action is Action')); refused(withAction('action in []'));
  assert.deepStrictEqual(parse(withAction('action in [Action::"a"]'))[0].action, { op: 'in', entities: [act('a')] });
});

test('AC6: anything outside the grammar is refused', T, () => {
  refused(withCondition('context.a like "x*"')); refused(withCondition('if context.a then context.b else context.c'));
  refused(withCondition('context.a < 1')); refused(withCondition('context.a + 1'));
  refused(withCondition('context.a == -1')); refused(withCondition('context.a == {a: 1}'));
  refused(withCondition('["a"].containsAll(["a"])')); refused(withCondition('context["a"]'));
  refused(withCondition('ip("1.2.3.4")')); refused(withCondition('context.a == A::B::"x"'));
  refused('@id("t.a")\nforbid (principal == ?principal, action, resource);');
  refused(withCondition('context.a == context.b == context.c'));
  refused(withCondition('["a",].contains(context.a)'));
  refused(withAction('action in [Action::"a",]'));
  refused('@id("t.a")\nforbid (principal, action, resource)');
  refused(withCondition('context.a == "x')); refused(withCondition('["a"'));
  refused(withCondition('')); refused(withCondition('context.a $ 1'));
  ok(withCondition('context.a == 1'));
});

test('AC7: string escapes, control characters and integer range', T, () => {
  assert.deepStrictEqual(cond('context.a == "a\\"b\\\\c"'), bin('eq', get(ctx, 'a'), lit('a"b\\c')));
  refused(withCondition('context.a == "a\\nb"')); refused(withCondition('context.a == "a\\Ab"'));
  refused(withCondition('context.a == "a\\xb"')); refused(withCondition('context.a == "a\tb"'));
  refused(withCondition('context.a == "a\nb"'));
  refused(withCondition('context.a == 9007199254740992'));
  assert.deepStrictEqual(cond('context.a == 9007199254740991'), bin('eq', get(ctx, 'a'), lit(9007199254740991)));
});

test('AC8: Cedar reserved words cannot be identifiers', T, () => {
  refused('@id("t.a")\nforbid (principal == if::"x", action, resource);');
  refused(withCondition('context.a == __cedar::"x"'));
  refused(withCondition('context.then')); refused(withCondition('context has like'));
  refused('@id("t.a")\nforbid (principal, action, resource is true);');
  assert.deepStrictEqual(cond('context has "if"'), has(ctx, 'if'));
});

test('AC9: deep nesting is bounded with PolicySyntaxError', T, () => {
  refused(withCondition(`${'('.repeat(65)}true${')'.repeat(65)}`));
  refused(withCondition(`${'!'.repeat(65)}true`));
  refused(withCondition(`${'['.repeat(65)}${']'.repeat(65)}`)); refused(withCondition(`${'('.repeat(10000)}true${')'.repeat(10000)}`));
  refused(withCondition(`${'['.repeat(10000)}${']'.repeat(10000)}`));
  ok(withCondition(`${'('.repeat(10)}true${')'.repeat(10)}`));
});

test('AC10: errors carry an exact file, line and column', T, () => {
  const at = (text: string, line: number, column: number) => assert.throws(() => parse(text), (e) => {
    assert.ok(e instanceof PolicySyntaxError && e instanceof Error);
    assert.deepStrictEqual([e.file, e.line, e.column], ['p.cedar', line, column]);
    assert.ok(e.message.startsWith(`p.cedar:${line}:${column}: `), e.message);
    return true;
  });
  at(withCondition('context.a $ 1'), 2, 55);
  at(withCondition('context.a == }'), 2, 58);
  at('// c\n\n@id("t.a")\nforbid (principal, action, resource) when { $ };', 4, 45);
});

test('AC11: empty input gives no policies', T, () => {
  assert.deepStrictEqual(parse(''), []);
  assert.deepStrictEqual(parse('// a\n\n  // b\n'), []);
});

test('only plain spaces, tabs and newlines separate tokens, and a comment cannot hide the next policy', T, () => {
  const two = (sep: string) => `// note${sep}${withId('t.a')}${sep}${withId('t.b')}`;
  for (const sep of ['\n', '\r\n']) assert.deepStrictEqual(parse(two(sep)).map((p) => [p.id, p.line]), [['t.a', 2], ['t.b', 4]]);
  refused(two('\r'));
  refused(`${withId('t.a')} // note\r${withId('t.b')}`);
  for (const c of ['\ufeff', '\u00a0', '\u2028', '\v', '\f']) refused(`${c}${withId('t.a')}`);
  ok(`\t ${withId('t.a')}`);
});
