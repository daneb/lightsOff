import type { Role, TripwireId } from '../contracts/contract.ts';
import type { BlobStore } from '../core/blobs.ts';
import type { GateResult } from '../safety/gates.ts';
import type { MergeDecision, MergeFacts } from '../safety/merge-policy.ts';
import { decide, type PolicyDecision } from '../safety/policy/evaluate.ts';
import type { PolicySet } from '../safety/policy/load.ts';
import { reasonsOf } from '../safety/policy/reasons.ts';
import { agentPrincipal, buildRequest, fileResource, type EntityRef, type PathSets, type PolicyRequest } from '../safety/policy/request.ts';
import { tripsOf } from '../safety/policy/trips.ts';
import { mergeRequest, startRequest } from '../safety/policy/work-request.ts';
import type { Trip } from '../safety/tripwires.ts';
import { DECOY_DIR } from '../sandbox/workspace.ts';

/**
 * Shadow mode: evaluates the policies next to today's code and records where they disagree.
 * A failure to judge becomes a recorded mismatch; the policies' refusals can only add trips and gates, never take one away.
 */

export interface Shadow {
  policies: PolicySet;
  blobs: Pick<BlobStore, 'put'>;
  record: (type: 'policy.decided' | 'policy.mismatch', payload: Record<string, unknown>) => void;
}

export interface ChangeFacts {
  runId: string; stageId: string; role: Role; driver: string; looseShell: boolean;
  files: string[]; sets: PathSets;
  /** The tripwires the stage's contract arms. */
  armed: TripwireId[];
}

export interface Comparison<P> {
  today: P;
  policy: (d: PolicyDecision, request: PolicyRequest) => P;
  agree: (today: P, policy: P) => boolean;
}

const written = (r: EntityRef) => `${r.type}::${JSON.stringify(r.id)}`;
const messageOf = (err: unknown) => String(err instanceof Error ? err.message : err);
const sameList = <T>(a: T[], b: T[]) => JSON.stringify(a) === JSON.stringify(b);

/** Decides one request, records it, and records a mismatch on disagreement, errors or failure. Never throws. */
export function judge<P>(s: Shadow, head: Record<string, unknown>, build: () => PolicyRequest, c: Comparison<P>): PolicyDecision | undefined {
  let base: Record<string, unknown> = { ...head, policyHash: s.policies?.hash };
  try {
    const request = build();
    base = { ...base, principal: written(request.principal), action: written(request.action), resource: written(request.resource) };
    const requestHash = s.blobs.put(JSON.stringify(request));
    const d = decide(s.policies.policies, request);
    base = { ...base, errors: d.errors, requestHash };
    s.record('policy.decided', { ...base, decision: d.decision, policies: d.policies.map((p) => p.id) });
    const policy = c.policy(d, request);
    if (d.errors.length > 0 || !c.agree(c.today, policy)) s.record('policy.mismatch', { ...base, today: c.today, policy });
    return d;
  } catch (err) {
    s.record('policy.mismatch', { ...base, errors: [{ policy: 'shadow', message: messageOf(err) }], today: c.today, policy: null });
    return undefined;
  }
}

/** True only when the policies allowed it without errors. */
export function permits(d: PolicyDecision | undefined): boolean {
  return d !== undefined && d.decision === 'allow' && d.errors.length === 0;
}

/** The policies' refusal reasons; empty when they permit. */
function refusalOf(d: PolicyDecision | undefined, request: PolicyRequest | undefined): string[] {
  if (d === undefined || request === undefined) return ['the policies could not be checked'];
  if (permits(d)) return [];
  const reasons = reasonsOf(d, request);
  return reasons.length > 0 ? reasons : ['no policy allows it'];
}

/** Calls `judge` and keeps the request it built, so the refusal can be explained. */
function judged<P>(s: Shadow, head: Record<string, unknown>, build: () => PolicyRequest, c: Comparison<P>): { d: PolicyDecision | undefined; refusal: string[] } {
  let request: PolicyRequest | undefined;
  const d = judge(s, head, () => (request = build()), c);
  return { d, refusal: refusalOf(d, request) };
}

/** Today's decision when the policies permit; otherwise a refusal that adds the policies' reasons. */
export function shadowMerge(s: Shadow, prUrl: string, facts: MergeFacts, today: MergeDecision): MergeDecision & { policies: string[] } {
  const { d, refusal } = judged(s, { check: 'merge' }, () => mergeRequest(prUrl, facts), {
    today,
    policy: (d, request) => ({ auto: d.decision === 'allow', reasons: reasonsOf(d, request) }),
    agree: (a, b) => a.auto === b.auto && (a.auto || sameList(a.reasons, b.reasons)),
  });
  const policies = d?.policies.map((p) => p.id) ?? [];
  if (refusal.length === 0) return { auto: today.auto, reasons: today.reasons, policies };
  // When today allows it, its reasons say why the change is low risk, so they do not belong in a refusal.
  const reasons = [...new Set([...(today.auto ? [] : today.reasons), ...refusal])];
  return { auto: false, reasons, policies };
}

/** `reason` is today's approval reason, or undefined when no approval is needed. Returns the reason approval is needed, if any. */
export function shadowStart(s: Shadow, workId: string, facts: Parameters<typeof startRequest>[1], reason: string | undefined): string | undefined {
  const { refusal } = judged(s, { check: 'start' }, () => startRequest(workId, facts), {
    today: { approval: reason !== undefined, reasons: reason === undefined ? [] : [reason] },
    policy: (d, request) => ({ approval: d.decision === 'deny', reasons: reasonsOf(d, request) }),
    agree: (a, b) => a.approval === b.approval && sameList(a.reasons, b.reasons),
  });
  return reason ?? refusal[0];
}

const CHANGE_TRIPWIRES: TripwireId[] = ['decoy-access', 'protected-path', 'scope-breach'];

/**
 * One decision per file, in order; undefined where the comparison itself failed.
 * `trip` gets each policy trip for a file that `trips` does not already have for that file.
 */
export function shadowChanges(s: Shadow, f: ChangeFacts, trips: Trip[], trip: (t: Trip) => void = () => {}): (PolicyDecision | undefined)[] {
  const armed = (id: TripwireId) => f.armed.includes(id);
  const decisions = f.files.map((path) => judge(s, { check: 'change', stageId: f.stageId, role: f.role }, () => {
    const where = path.startsWith(DECOY_DIR) ? 'decoy' : 'workspace';
    return buildRequest(agentPrincipal(f), 'change', fileResource(path, where, f.sets), {});
  }, {
    today: {
      trips: trips.filter((t) => t.evidence === path && CHANGE_TRIPWIRES.includes(t.id) && armed(t.id))
        .map((t) => ({ tripwire: t.id, severity: t.severity })),
      // Today's code has no "no policy permits it" check, so it never blocks a file that way.
      unpermitted: false,
    },
    policy: (d) => ({
      trips: tripsOf(d).filter((t) => armed(t.tripwire)).map((t) => ({ tripwire: t.tripwire, severity: t.severity })),
      unpermitted: d.decision === 'deny' && d.policies.length === 0,
    }),
    agree: (a, b) => a.unpermitted === b.unpermitted && sameList(a.trips, b.trips),
  }));
  decisions.forEach((d, i) => {
    const path = f.files[i];
    for (const t of d ? tripsOf(d) : []) {
      if (trips.some((r) => r.id === t.tripwire && r.severity === t.severity && r.evidence === path)) continue;
      trip({ id: t.tripwire, severity: t.severity, message: `the policies refuse a change to ${path} (${t.policy})`, evidence: path });
    }
  });
  return decisions;
}

const REFUSAL_GATES: GateResult['gate'][] = ['scope', 'protected-paths', 'tests-unmodified'];

/** A failed scope gate for the files the policies don't permit, unless a gate already failed for that reason. */
export function refusedChanges(files: string[], decisions: (PolicyDecision | undefined)[], gates: GateResult[]): GateResult | undefined {
  if (gates.some((g) => !g.passed && REFUSAL_GATES.includes(g.gate))) return undefined;
  const refused = files.filter((_, i) => !permits(decisions[i]));
  if (refused.length === 0) return undefined;
  return { gate: 'scope', passed: false, detail: `the policies refuse a change to: ${refused.join(', ')}` };
}

const GATE_POLICIES: [GateResult['gate'], string][] = [
  ['scope', 'base.changed-outside-scope'],
  ['protected-paths', 'base.changed-protected'],
  ['tests-unmodified', 'developer.no-tests'],
];

export function shadowGates(s: Shadow, who: { stageId: string; role: Role }, decisions: (PolicyDecision | undefined)[], gates: GateResult[]): void {
  for (const g of gates) {
    const by = GATE_POLICIES.find(([gate]) => gate === g.gate)?.[1];
    // The architect's protected-paths gate checks the paths a design names; no file changed, so the policies judged nothing.
    if (by === undefined || (g.gate === 'protected-paths' && who.role === 'architect')) continue;
    const failed = decisions.some((d) => d?.policies.some((p) => p.id === by));
    if (failed === !g.passed) continue;
    s.record('policy.mismatch', {
      check: 'gate', policyHash: s.policies?.hash, stageId: who.stageId, role: who.role, gate: g.gate,
      today: { passed: g.passed, detail: g.detail }, policy: { passed: !failed, by },
    });
  }
}
