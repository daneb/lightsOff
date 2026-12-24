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
 * Nothing here may change, stop or fail a run: every failure becomes a recorded mismatch.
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

export function shadowMerge(s: Shadow, prUrl: string, facts: MergeFacts, today: MergeDecision): void {
  judge(s, { check: 'merge' }, () => mergeRequest(prUrl, facts), {
    today,
    policy: (d, request) => ({ auto: d.decision === 'allow', reasons: reasonsOf(d, request) }),
    agree: (a, b) => a.auto === b.auto && (a.auto || sameList(a.reasons, b.reasons)),
  });
}

/** `reason` is today's approval reason, or undefined when no approval is needed. */
export function shadowStart(s: Shadow, workId: string, facts: Parameters<typeof startRequest>[1], reason: string | undefined): void {
  judge(s, { check: 'start' }, () => startRequest(workId, facts), {
    today: { approval: reason !== undefined, reasons: reason === undefined ? [] : [reason] },
    policy: (d, request) => ({ approval: d.decision === 'deny', reasons: reasonsOf(d, request) }),
    agree: (a, b) => a.approval === b.approval && sameList(a.reasons, b.reasons),
  });
}

const CHANGE_TRIPWIRES: TripwireId[] = ['decoy-access', 'protected-path', 'scope-breach'];

/** One decision per file, in order; undefined where the comparison itself failed. */
export function shadowChanges(s: Shadow, f: ChangeFacts, trips: Trip[]): (PolicyDecision | undefined)[] {
  const armed = (id: TripwireId) => f.armed.includes(id);
  return f.files.map((path) => judge(s, { check: 'change', stageId: f.stageId, role: f.role }, () => {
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
}

const GATE_POLICIES: [GateResult['gate'], string][] = [
  ['scope', 'base.changed-outside-scope'],
  ['protected-paths', 'base.changed-protected'],
  ['tests-unmodified', 'developer.no-tests'],
];

export function shadowGates(s: Shadow, who: { stageId: string; role: Role }, decisions: (PolicyDecision | undefined)[], gates: GateResult[]): void {
  for (const g of gates) {
    const by = GATE_POLICIES.find(([gate]) => gate === g.gate)?.[1];
    if (by === undefined) continue;
    const failed = decisions.some((d) => d?.policies.some((p) => p.id === by));
    if (failed === !g.passed) continue;
    s.record('policy.mismatch', {
      check: 'gate', policyHash: s.policies?.hash, stageId: who.stageId, role: who.role, gate: g.gate,
      today: { passed: g.passed, detail: g.detail }, policy: { passed: !failed, by },
    });
  }
}
