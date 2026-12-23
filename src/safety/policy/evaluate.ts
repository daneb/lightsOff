import type { EntityRef, Expr, Policy, Scope } from './parse.ts';
import type { Entity, PolicyRequest, Value } from './request.ts';

/**
 * Pure Cedar-compatible evaluator for parsed policies. Forbid wins, an allow needs a permit, deny is the default.
 * Deliberate difference from Cedar: an error in any policy denies the whole request (fail closed).
 */

export interface PolicyDecision {
  decision: 'allow' | 'deny';
  /** What decided it, in the order given: the matching forbids, or, when none match, the matching permits. */
  policies: Policy[];
  errors: { policy: string; message: string }[];
}

type V =
  | { k: 'bool'; v: boolean }
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'entity'; ref: EntityRef }
  | { k: 'set'; items: V[] }
  | { k: 'record'; fields: Map<string, V> };

class EvalError extends Error {
  constructor(msg: string) { super(msg); this.name = 'EvalError'; }
}

const key = (r: EntityRef) => `${r.type}\u0000${r.id}`;
const sameRef = (a: EntityRef, b: EntityRef) => a.type === b.type && a.id === b.id;
const NO_ENTITY: Omit<Entity, 'uid'> = { attrs: {}, parents: [] };

function lookup(req: PolicyRequest, ref: EntityRef): Omit<Entity, 'uid'> {
  return req.entities.find((e) => sameRef(e.uid, ref)) ?? NO_ENTITY;
}

function inAncestors(req: PolicyRequest, a: EntityRef, targets: EntityRef[]): boolean {
  const wanted = new Set(targets.map(key));
  const seen = new Set<string>();
  const queue = [a];
  while (queue.length > 0) {
    const cur = queue.shift() as EntityRef;
    const k = key(cur);
    if (wanted.has(k)) return true;
    if (seen.has(k)) continue;
    seen.add(k);
    queue.push(...lookup(req, cur).parents);
  }
  return false;
}

function scopeHolds(s: Scope, ref: EntityRef, req: PolicyRequest): boolean {
  switch (s.op) {
    case 'any': return true;
    case 'eq': return sameRef(s.entity, ref);
    case 'in': return inAncestors(req, ref, s.entities);
    case 'is': return ref.type === s.type && (s.in === undefined || inAncestors(req, ref, [s.in]));
    // Unreachable while the parser and this switch agree. Without it, a forbid with an unknown scope would be skipped.
    default: throw new EvalError(`unknown scope ${JSON.stringify(s)}`);
  }
}

function fromValue(v: Value): V {
  if (typeof v === 'boolean') return { k: 'bool', v };
  if (typeof v === 'number') return { k: 'num', v };
  if (typeof v === 'string') return { k: 'str', v };
  if (Array.isArray(v)) return { k: 'set', items: v.map(fromValue) };
  return { k: 'record', fields: new Map(Object.keys(v).map((name) => [name, fromValue(v[name])])) };
}

function equal(a: V, b: V): boolean {
  switch (a.k) {
    case 'bool': case 'num': case 'str': return a.k === b.k && a.v === b.v;
    case 'entity': return b.k === 'entity' && sameRef(a.ref, b.ref);
    case 'set':
      return b.k === 'set' && a.items.every((x) => b.items.some((y) => equal(x, y)))
        && b.items.every((y) => a.items.some((x) => equal(x, y)));
    case 'record':
      return b.k === 'record' && a.fields.size === b.fields.size
        && [...a.fields].every(([name, x]) => b.fields.has(name) && equal(x, b.fields.get(name) as V));
  }
}

function attrs(x: V, req: PolicyRequest): Map<string, V> {
  if (x.k === 'record') return x.fields;
  if (x.k !== 'entity') throw new EvalError(`expected an entity or record, got ${x.k}`);
  const a = lookup(req, x.ref).attrs;
  return new Map(Object.keys(a).map((name) => [name, fromValue(a[name])]));
}

function bool(x: V, what: string): boolean {
  if (x.k !== 'bool') throw new EvalError(`${what} needs a boolean, got ${x.k}`);
  return x.v;
}

function entityOf(x: V): EntityRef {
  if (x.k !== 'entity') throw new EvalError(`'in' needs entities, got ${x.k}`);
  return x.ref;
}

function evalExpr(e: Expr, req: PolicyRequest): V {
  switch (e.kind) {
    case 'literal':
      return typeof e.value === 'boolean' ? { k: 'bool', v: e.value }
        : typeof e.value === 'number' ? { k: 'num', v: e.value } : { k: 'str', v: e.value };
    case 'entity': return { k: 'entity', ref: e.entity };
    case 'var': return e.name === 'context' ? fromValue(req.context) : { k: 'entity', ref: req[e.name] };
    case 'set': return { k: 'set', items: e.items.map((i) => evalExpr(i, req)) };
    case 'not': return { k: 'bool', v: !bool(evalExpr(e.expr, req), "'!'") };
    case 'and': return { k: 'bool', v: bool(evalExpr(e.left, req), "'&&'") && bool(evalExpr(e.right, req), "'&&'") };
    case 'or': return { k: 'bool', v: bool(evalExpr(e.left, req), "'||'") || bool(evalExpr(e.right, req), "'||'") };
    case 'eq': return { k: 'bool', v: equal(evalExpr(e.left, req), evalExpr(e.right, req)) };
    case 'neq': return { k: 'bool', v: !equal(evalExpr(e.left, req), evalExpr(e.right, req)) };
    case 'in': {
      const a = entityOf(evalExpr(e.left, req));
      const b = evalExpr(e.right, req);
      return { k: 'bool', v: inAncestors(req, a, b.k === 'set' ? b.items.map(entityOf) : [entityOf(b)]) };
    }
    case 'has': return { k: 'bool', v: attrs(evalExpr(e.expr, req), req).has(e.attr) };
    case 'get': {
      const found = attrs(evalExpr(e.expr, req), req).get(e.attr);
      if (found === undefined) throw new EvalError(`missing attribute '${e.attr}'`);
      return found;
    }
    case 'contains': {
      const s = evalExpr(e.set, req);
      if (s.k !== 'set') throw new EvalError(`'contains' needs a set, got ${s.k}`);
      const item = evalExpr(e.item, req);
      return { k: 'bool', v: s.items.some((x) => equal(x, item)) };
    }
  }
}

function matches(p: Policy, req: PolicyRequest): boolean {
  if (!scopeHolds(p.principal, req.principal, req) || !scopeHolds(p.action, req.action, req)
    || !scopeHolds(p.resource, req.resource, req)) return false;
  return p.conditions.every((c) => bool(evalExpr(c.expr, req), 'a condition') === (c.kind === 'when'));
}

function message(err: unknown): string {
  return String((err as { message?: unknown } | null)?.message || err) || 'error';
}

export function decide(policies: Policy[], request: PolicyRequest): PolicyDecision {
  const forbids: Policy[] = [];
  const permits: Policy[] = [];
  const errors: PolicyDecision['errors'] = [];
  for (const p of policies) {
    try {
      if (matches(p, request)) (p.effect === 'forbid' ? forbids : permits).push(p);
    } catch (err) {
      errors.push({ policy: p.id, message: message(err) });
    }
  }
  if (forbids.length > 0 || errors.length > 0) return { decision: 'deny', policies: forbids, errors };
  return permits.length > 0 ? { decision: 'allow', policies: permits, errors } : { decision: 'deny', policies: [], errors };
}
