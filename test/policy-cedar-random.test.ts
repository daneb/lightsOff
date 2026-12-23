import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAuthorized, policySetTextToParts, policyToJson } from '@cedar-policy/cedar-wasm/nodejs';
import { parsePolicies, PolicySyntaxError, type Policy } from '../src/safety/policy/parse.ts';
import { decide } from '../src/safety/policy/evaluate.ts';
import type { PolicyRequest } from '../src/safety/policy/request.ts';

const T = { timeout: 10_000 };
const PREFIX = '@id("p0") permit(principal, action, resource) when { ';
const bangs = (n: number) => `${PREFIX}${'!'.repeat(n)}true };`;
const cedarType = (text: string) => policySetTextToParts(text).type;
const syntaxError = (line: number, column: number) => (err: unknown) => {
  assert.ok(err instanceof PolicySyntaxError, `expected PolicySyntaxError, got ${String(err)}`);
  assert.equal(err.line, line);
  assert.equal(err.column, column);
  assert.match(err.message, /too many '!' in a row/);
  return true;
};

test("AC1: one '!' is accepted by parsePolicies and by real Cedar", T, () => {
  assert.equal(parsePolicies(bangs(1), 't.cedar').length, 1);
  assert.equal(cedarType(bangs(1)), 'success');
});
test("AC1: four '!' in a row are accepted by parsePolicies and by real Cedar", T, () => {
  assert.equal(parsePolicies(bangs(4), 't.cedar').length, 1);
  assert.equal(cedarType(bangs(4)), 'success');
});
test("AC1: five '!' in a row are a PolicySyntaxError at the first '!', and real Cedar refuses them", T, () => {
  assert.throws(() => parsePolicies(bangs(5), 't.cedar'), syntaxError(1, 54));
  assert.equal(cedarType(bangs(5)), 'failure');
});
test("AC1: sixty '!' in a row are a PolicySyntaxError at the first '!', and real Cedar refuses them", T, () => {
  assert.throws(() => parsePolicies(bangs(60), 't.cedar'), syntaxError(1, 54));
  assert.equal(cedarType(bangs(60)), 'failure');
});
test("AC1: a too-long run later in the text is reported at its own first '!'", T, () => {
  const text = `${PREFIX}\n  true && !!!!!false };`;
  assert.throws(() => parsePolicies(text, 't.cedar'), syntaxError(2, 11));
  assert.equal(cedarType(text), 'failure');
});
test("AC2: parentheses start a new run of '!'", T, () => {
  const text = `${PREFIX}!!!!(!!!!true) };`;
  assert.equal(parsePolicies(text, 't.cedar').length, 1);
  assert.equal(cedarType(text), 'success');
});

// ---- Seeded random comparison with real Cedar (AC3–AC7) ----
const SEED = 0x5eed1234;
type Rng = () => number;
function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <X>(rng: Rng, xs: readonly X[]): X => xs[Math.floor(rng() * xs.length)];

const ATTRS = ['flag', 'n', 'name', 'tags', 'rec', 'nope'] as const;
const LEAVES = ['true', 'false', '0', '1', '"a"', 'context', 'principal', 'resource',
  'Role::"dev"', 'Agent::"a"', 'File::"f"', 'FileSet::"s"'] as const;
const PRINCIPALS = ['principal', 'principal == Agent::"a"', 'principal == Agent::"b"', 'principal in Role::"dev"',
  'principal is Agent', 'principal is Agent in Role::"dev"', 'principal is Role'] as const;
const ACTIONS = ['action', 'action == Action::"read"', 'action in [Action::"read", Action::"edit"]', 'action == Action::"edit"'] as const;
const RESOURCES = ['resource', 'resource == File::"f"', 'resource in FileSet::"s"', 'resource is File',
  'resource is File in FileSet::"s"', 'resource is File in FileSet::"t"'] as const;

function genExpr(rng: Rng, depth: number): string {
  const sub = () => { const e = genExpr(rng, depth - 1); return rng() < 0.5 ? `(${e})` : e; };
  if (depth <= 0 || rng() < 0.25) {
    const leaf = pick(rng, LEAVES);
    return rng() < 0.4 && ['context', 'principal', 'resource'].includes(leaf) ? `${leaf}.${pick(rng, ATTRS)}` : leaf;
  }
  switch (Math.floor(rng() * 9)) {
    case 0: return `!${sub()}`;
    case 1: return `${sub()} && ${sub()}`;
    case 2: return `${sub()} || ${sub()}`;
    case 3: return `${sub()} == ${sub()}`;
    case 4: return `${sub()} != ${sub()}`;
    case 5: return `${sub()} in ${sub()}`;
    case 6: return `${sub()} has ${pick(rng, ATTRS)}`;
    case 7: return `${sub()}.contains(${genExpr(rng, depth - 1)})`;
    default: return `[${genExpr(rng, depth - 1)}, ${genExpr(rng, depth - 1)}]`;
  }
}
function genPolicySet(rng: Rng): string {
  const count = 1 + Math.floor(rng() * 3);
  return Array.from({ length: count }, (_, k) => {
    const effect = rng() < 0.6 ? 'permit' : 'forbid';
    const conds = Array.from({ length: Math.floor(rng() * 3) },
      () => ` ${rng() < 0.75 ? 'when' : 'unless'} { ${genExpr(rng, 1 + Math.floor(rng() * 3))} }`).join('');
    return `@id("p${k}") ${effect}(${pick(rng, PRINCIPALS)}, ${pick(rng, ACTIONS)}, ${pick(rng, RESOURCES)})${conds};`;
  }).join('\n');
}
const genSets = (seed: number, n: number) => { const rng = mulberry32(seed); return Array.from({ length: n }, () => genPolicySet(rng)); };

const ref = (type: string, id: string) => ({ type, id });
const REQUEST: PolicyRequest = {
  principal: ref('Agent', 'a'), action: ref('Action', 'read'), resource: ref('File', 'f'),
  context: { flag: true, n: 1, name: 'a', tags: ['a', 'b'], rec: { x: 1, y: true } },
  entities: [
    { uid: ref('Agent', 'a'), attrs: { flag: false, n: 0, name: 'al', tags: ['a'], rec: { x: 0 } }, parents: [ref('Role', 'dev')] },
    { uid: ref('File', 'f'), attrs: { flag: true, n: 1, name: 'a', tags: [], rec: {} }, parents: [ref('FileSet', 's')] },
    { uid: ref('Role', 'dev'), attrs: { flag: true, n: 1 }, parents: [] },
  ],
};

interface Outcome { decision: string; ids: string[]; errors: string[] }
function cedarAnswer(text: string): Outcome | string {
  const parts = policySetTextToParts(text);
  if (parts.type === 'failure') return `policySetTextToParts failed: ${JSON.stringify(parts.errors)}`;
  const byId: Record<string, string> = {};
  for (const p of parts.policies) {
    const j = policyToJson(p);
    if (j.type === 'failure') return `policyToJson failed: ${JSON.stringify(j.errors)}`;
    byId[String(j.json.annotations?.id)] = p;
  }
  const a = isAuthorized({ ...REQUEST, policies: { staticPolicies: byId } });
  if (a.type === 'failure') return `isAuthorized failed: ${JSON.stringify(a.errors)}`;
  const d = a.response.diagnostics;
  return { decision: a.response.decision, ids: [...d.reason].sort(), errors: [...new Set(d.errors.map((e) => e.policyId))].sort() };
}
function oursAnswer(policies: Policy[]): Outcome {
  const d = decide(policies, REQUEST);
  return { decision: d.decision, ids: d.policies.map((p) => p.id).sort(), errors: [...new Set(d.errors.map((e) => e.policy))].sort() };
}
function mismatch(ours: Outcome, cedar: Outcome | string): boolean {
  if (typeof cedar === 'string') return true;
  if (cedar.errors.length > 0) return ours.decision !== 'deny' || JSON.stringify(ours.errors) !== JSON.stringify(cedar.errors);
  return ours.errors.length > 0 || ours.decision !== cedar.decision || JSON.stringify(ours.ids) !== JSON.stringify(cedar.ids);
}

// Random sets are rarely this close to equal, so these cases are written out.
test('set equality ignores order and repeats, and looks both ways, as in real Cedar', T, () => {
  const cases: [string, boolean][] = [['[1] == [1, 2]', false], ['[1, 2] == [1]', false], ['[] == [1]', false], ['[1] == []', false],
    ['[1, 2] == [2, 1]', true], ['[1, 1] == [1]', true], ['[1] == [1, 1]', true], ['[] == []', true]];
  for (const [expr, equal] of cases) {
    const text = `${PREFIX}${expr} };`;
    const expected: Outcome = { decision: equal ? 'allow' : 'deny', ids: equal ? ['p0'] : [], errors: [] };
    assert.deepEqual(oursAnswer(parsePolicies(text, 't.cedar')), expected, `ours: ${expr}`);
    assert.deepEqual(cedarAnswer(text), expected, `cedar: ${expr}`);
  }
});

test('AC7: the same seed produces the same policy sets, and a different seed different ones', T, () => {
  assert.deepEqual(genSets(SEED, 20), genSets(SEED, 20));
  assert.notDeepEqual(genSets(SEED, 20), genSets(SEED + 1, 20));
});

test('AC3–AC6: parsePolicies/decide agree with real Cedar on 3,000 seeded random policy sets', { timeout: 60_000 }, () => {
  const counts = { compared: 0, allowed: 0, forbidden: 0, errored: 0 };
  let first: string | undefined;
  for (const text of genSets(SEED, 3000)) {
    let policies: Policy[];
    try { policies = parsePolicies(text, 'random.cedar'); } catch { continue; }
    counts.compared++;
    const ours = oursAnswer(policies);
    const cedar = cedarAnswer(text);
    if (typeof cedar !== 'string' && cedar.errors.length > 0) counts.errored++;
    else if (typeof cedar !== 'string' && cedar.decision === 'allow') counts.allowed++;
    else if (typeof cedar !== 'string' && policies.some((p) => p.effect === 'forbid' && cedar.ids.includes(p.id))) counts.forbidden++;
    if (first === undefined && mismatch(ours, cedar)) {
      first = `seed ${SEED}\npolicies:\n${text}\nours: ${JSON.stringify(ours)}\ncedar: ${JSON.stringify(cedar)}`;
    }
  }
  assert.equal(first, undefined, `mismatch with real Cedar (seed ${SEED}):\n${first}`);
  assert.ok(counts.compared >= 1000, `only ${counts.compared} sets compared (seed ${SEED})`);
  assert.ok(counts.allowed >= 50, `only ${counts.allowed} allowed sets (seed ${SEED})`);
  assert.ok(counts.forbidden >= 50, `only ${counts.forbidden} sets denied by a forbid (seed ${SEED})`);
  assert.ok(counts.errored >= 50, `only ${counts.errored} sets with errors (seed ${SEED})`);
});
