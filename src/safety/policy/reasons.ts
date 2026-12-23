import type { PolicyDecision } from './evaluate.ts';
import type { PolicyRequest, Value } from './request.ts';

/** Turns a deny decision into the texts people read. Pure: placeholders are filled in a single pass. */

const PLACEHOLDER = /\{([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\}/g;

function valueAt(context: Record<string, Value>, path: string): Value | undefined {
  let cur: Value | undefined = context;
  for (const name of path.split('.')) {
    if (cur === undefined || typeof cur !== 'object' || Array.isArray(cur) || !Object.hasOwn(cur, name)) return undefined;
    cur = cur[name];
  }
  return cur;
}

function fill(template: string, context: Record<string, Value>): string {
  return template.replace(PLACEHOLDER, (whole: string, path: string) => {
    const v = valueAt(context, path);
    if (v === undefined || (typeof v === 'object' && !Array.isArray(v))) return whole;
    return Array.isArray(v) ? v.map(String).join(', ') : String(v);
  });
}

/** The `@reason` of each policy that denied the request, filled in from its context, then one line per error. */
export function reasonsOf(decision: PolicyDecision, request: PolicyRequest): string[] {
  if (decision.decision === 'allow') return [];
  const reasons = decision.policies.flatMap((p) => (p.annotations.reason === undefined ? [] : [fill(p.annotations.reason, request.context)]));
  return [...reasons, ...decision.errors.map((e) => `policy ${e.policy} failed: ${e.message}`)];
}
