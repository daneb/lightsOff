import type { TripwireId } from '../../contracts/contract.ts';

export interface EntityRef { type: string; id: string }

export type Scope =
  | { op: 'any' }
  | { op: 'eq'; entity: EntityRef }
  | { op: 'in'; entities: EntityRef[] }
  | { op: 'is'; type: string; in?: EntityRef };

export type Expr =
  | { kind: 'literal'; value: string | number | boolean }
  | { kind: 'entity'; entity: EntityRef }
  | { kind: 'var'; name: 'principal' | 'action' | 'resource' | 'context' }
  | { kind: 'set'; items: Expr[] }
  | { kind: 'not'; expr: Expr }
  | { kind: 'and' | 'or' | 'eq' | 'neq' | 'in'; left: Expr; right: Expr }
  | { kind: 'has'; expr: Expr; attr: string }
  | { kind: 'get'; expr: Expr; attr: string }
  | { kind: 'contains'; set: Expr; item: Expr };

export interface Policy {
  id: string;
  effect: 'permit' | 'forbid';
  annotations: { tripwire?: string; severity?: string; strikes?: string; final?: string; reason?: string };
  principal: Scope;
  action: Scope;
  resource: Scope;
  conditions: { kind: 'when' | 'unless'; expr: Expr }[];
  file: string;
  line: number;
}

export class PolicySyntaxError extends Error {
  file: string; line: number; column: number;
  constructor(file: string, line: number, column: number, msg: string) {
    super(`${file}:${line}:${column}: ${msg}`);
    this.name = 'PolicySyntaxError';
    this.file = file; this.line = line; this.column = column;
  }
}

const TRIPWIRES = {
  'canary-leak': true, 'decoy-access': true, 'tool-violation': true, 'scope-breach': true, 'protected-path': true,
  'source-tamper': true, 'injection-marker': true, 'budget-exceeded': true, 'ledger-integrity': true,
} satisfies Record<TripwireId, true>;
const RESERVED = new Set(['true', 'false', 'if', 'then', 'else', 'in', 'is', 'like', 'has', '__cedar']);
const ANNOTATIONS = new Set(['id', 'tripwire', 'severity', 'strikes', 'final', 'reason']);
const SEVERITIES = new Set(['critical', 'high', 'medium']);
const VARS = new Set(['principal', 'action', 'resource', 'context']);
const RELATIONS = { '==': 'eq', '!=': 'neq', in: 'in' } as const;
const MAX_DEPTH = 64;
type Pos = { line: number; col: number };
interface Token extends Pos { t: 'ident' | 'str' | 'int' | 'punct' | 'eof'; v: string }
type Fail = (pos: Pos, msg: string) => never;

function lex(text: string, fail: Fail): Token[] {
  const tokens: Token[] = [];
  let i = 0, line = 1, lineStart = 0;
  const here = (): Pos => ({ line, col: i - lineStart + 1 });
  while (true) {
    while (i < text.length && /[ \t\r\n]/.test(text[i])) {
      // Cedar ends a comment at a lone \r and most editors don't show one: refuse it, or it could hide a rule.
      if (text[i] === '\r' && text[i + 1] !== '\n') fail(here(), 'carriage return without a newline');
      if (text[i++] === '\n') { line++; lineStart = i; }
    }
    if (text.startsWith('//', i)) { while (i < text.length && !/[\r\n]/.test(text[i])) i++; continue; }
    const pos = here();
    if (i >= text.length) return [...tokens, { t: 'eof', v: '', ...pos }];
    const m = /^(?:([A-Za-z_]\w*)|(\d+)|(::|==|!=|&&|\|\||[@(),;{}[\].!]))/.exec(text.slice(i));
    if (m) {
      if (m[2] && Number(m[2]) > Number.MAX_SAFE_INTEGER) fail(pos, `integer out of range: ${m[2]}`);
      tokens.push({ t: m[1] ? 'ident' : m[2] ? 'int' : 'punct', v: m[0], ...pos });
      i += m[0].length;
      continue;
    }
    if (text[i] !== '"') fail(pos, `unexpected character '${text[i]}'`);
    let v = '';
    for (i++; text[i] !== '"'; i++) {
      if (i >= text.length) fail(pos, 'unclosed string');
      if (/[\x00-\x1f\x7f]/.test(text[i])) fail(here(), 'control character in string');
      if (text[i] === '\\' && text[++i] !== '"' && text[i] !== '\\') fail(here(), 'invalid escape');
      v += text[i];
    }
    tokens.push({ t: 'str', v, ...pos }); i++;
  }
}

export function parsePolicies(text: string, file: string): Policy[] {
  const fail: Fail = (pos, msg) => { throw new PolicySyntaxError(file, pos.line, pos.col, msg); };
  const tokens = lex(text, fail);
  let i = 0, depth = 0;
  const peek = (k = 0) => tokens[Math.min(i + k, tokens.length - 1)];
  const at = (v: string, k = 0) => (peek(k).t === 'ident' || peek(k).t === 'punct') && peek(k).v === v;
  const next = () => tokens[i < tokens.length - 1 ? i++ : i];
  const eat = (v: string) => at(v) && !!next();
  const expect = (v: string) => at(v) ? next() : fail(peek(), `expected '${v}'`);
  const str = () => peek().t === 'str' ? next().v : fail(peek(), 'expected string');
  const ident = () => peek().t === 'ident' && !RESERVED.has(peek().v) ? next().v : fail(peek(), 'expected identifier');
  const between = <T>(open: string, close: string, body: () => T): T => {
    expect(open);
    const result = body();
    return close ? (expect(close), result) : result;
  };
  const nested = <T>(open: string, close: string, body: () => T): T => {
    if (++depth > MAX_DEPTH) fail(peek(), `nesting deeper than ${MAX_DEPTH}`);
    try { return between(open, close, body); } finally { depth--; }
  };
  const list = <T>(item: () => T): T[] => { const items = [item()]; while (eat(',')) items.push(item()); return items; };
  const entity = (): EntityRef => { const type = ident(); expect('::'); return { type, id: str() }; };
  const scope = (name: 'principal' | 'action' | 'resource'): Scope => {
    expect(name);
    const tok = peek();
    let s: Scope = { op: 'any' };
    if (eat('==')) s = { op: 'eq', entity: entity() };
    else if (name === 'action' && at('in') && at('[', 1)) { next(); s = { op: 'in', entities: nested('[', ']', () => list(entity)) }; }
    else if (eat('in')) s = { op: 'in', entities: [entity()] };
    else if (name !== 'action' && eat('is')) { const type = ident(); s = eat('in') ? { op: 'is', type, in: entity() } : { op: 'is', type }; }
    const actions = s.op === 'eq' ? [s.entity] : s.op === 'in' ? s.entities : [];
    if (name === 'action' && actions.some((e) => e.type !== 'Action')) fail(tok, 'action entities must be of type Action');
    return s;
  };
  const primary = (): Expr => {
    const tok = peek();
    if (tok.t === 'int' || tok.t === 'str') return next(), { kind: 'literal', value: tok.t === 'int' ? Number(tok.v) : tok.v };
    if (at('true') || at('false')) return next(), { kind: 'literal', value: tok.v === 'true' };
    if (tok.t === 'ident' && VARS.has(tok.v)) return next(), { kind: 'var', name: tok.v as 'principal' };
    if (at('(')) return nested('(', ')', expr);
    if (at('[')) return { kind: 'set', items: nested('[', ']', () => at(']') ? [] : list(expr)) };
    return tok.t === 'ident' ? { kind: 'entity', entity: entity() } : fail(tok, 'expected expression');
  };
  const member = (): Expr => {
    let e = primary();
    while (eat('.')) {
      if (at('contains') && at('(', 1)) { next(); e = { kind: 'contains', set: e, item: nested('(', ')', expr) }; }
      else e = { kind: 'get', expr: e, attr: ident() };
    }
    return e;
  };
  const unary = (): Expr => {
    // Cedar refuses more than four '!' in a row; parentheses start a new run.
    if ([0, 1, 2, 3, 4].every((k) => at('!', k))) fail(peek(), "too many '!' in a row");
    return at('!') ? { kind: 'not', expr: nested('!', '', unary) } : member();
  };
  const relation = (): Expr => {
    const left = unary();
    const op = (['==', '!=', 'in'] as const).find((o) => at(o));
    if (op) { next(); return { kind: RELATIONS[op], left, right: unary() }; }
    if (eat('has')) return { kind: 'has', expr: left, attr: peek().t === 'str' ? str() : ident() };
    return left;
  };
  const leftAssoc = (op: string, kind: 'and' | 'or', operand: () => Expr) => (): Expr => {
    let e = operand();
    while (eat(op)) e = { kind, left: e, right: operand() };
    return e;
  };
  const and = leftAssoc('&&', 'and', relation);
  const expr = leftAssoc('||', 'or', and);
  const annotation = (into: Record<string, string>) => {
    expect('@');
    const tok = peek();
    if (tok.t !== 'ident' || !ANNOTATIONS.has(tok.v)) fail(tok, 'unknown annotation');
    if (tok.v in into) fail(tok, `duplicate annotation @${tok.v}`);
    next(); into[tok.v] = between('(', ')', str);
  };
  const ids = new Set<string>();
  const checkAnnotations = (pos: Pos, effect: string, { id, ...rest }: Record<string, string>) => {
    const has = (k: string) => k in rest;
    if (id === undefined || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(id)) fail(pos, 'missing or invalid @id');
    if (ids.has(id)) fail(pos, `duplicate @id "${id}"`); else ids.add(id);
    if (effect === 'permit' && Object.keys(rest).length > 0) fail(pos, 'only @id is allowed on permit');
    if (has('tripwire') !== has('severity')) fail(pos, '@tripwire and @severity must appear together');
    if ((has('strikes') || has('final')) && !has('tripwire')) fail(pos, '@strikes and @final need @tripwire');
    if (has('tripwire') && !Object.hasOwn(TRIPWIRES, rest.tripwire)) fail(pos, `unknown tripwire "${rest.tripwire}"`);
    if (has('severity') && !SEVERITIES.has(rest.severity)) fail(pos, `invalid severity "${rest.severity}"`);
    if (has('strikes') && !/^[1-9]$/.test(rest.strikes)) fail(pos, `invalid strikes "${rest.strikes}"`);
    if (has('final') && rest.final !== 'true') fail(pos, `invalid final "${rest.final}"`);
    return { id, annotations: rest };
  };
  const policy = (): Policy => {
    const first = peek(), notes: Record<string, string> = {};
    while (at('@')) annotation(notes);
    if (!at('permit') && !at('forbid')) fail(peek(), "expected 'permit' or 'forbid'");
    const effect = next().v as 'permit' | 'forbid';
    expect('(');
    const principal = scope('principal'); expect(',');
    const action = scope('action'); expect(',');
    const resource = scope('resource'); expect(')');
    const conditions: Policy['conditions'] = [];
    while (at('when') || at('unless')) conditions.push({ kind: next().v as 'when' | 'unless', expr: between('{', '}', expr) });
    expect(';');
    return { ...checkAnnotations(first, effect, notes), effect, principal, action, resource, conditions, file, line: first.line };
  };
  const policies: Policy[] = [];
  while (peek().t !== 'eof') policies.push(policy());
  return policies;
}
