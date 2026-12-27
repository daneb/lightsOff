import type { IssuedContract, Role, TripwireId } from '../contracts/contract.ts';
import type { DriverEvent } from '../drivers/types.ts';
import { decide, type PolicyDecision } from '../safety/policy/evaluate.ts';
import { agentPrincipal, buildRequest, fileResource, shellLineResource, toolContext, toolResource, type Entity, type PathSets } from '../safety/policy/request.ts';
import { tripsOf } from '../safety/policy/trips.ts';
import { isEscapeLine, judgeShellLine, pathsIn, TripwireMonitor, type Trip } from '../safety/tripwires.ts';
import type { Shadow } from './shadow.ts';

/** The policies judge each agent tool call next to TripwireMonitor; they can add trips, never take one away. */

export interface ToolFacts {
  runId: string; stageId: string; role: Role; driver: string; looseShell: boolean;
  track: string; contract: IssuedContract; sets: PathSets;
}

export interface ToolVerdict { decision: 'allow' | 'deny'; policies: string[] }

const TOOL_TRIPWIRES: TripwireId[] = ['decoy-access', 'protected-path', 'scope-breach', 'tool-violation'];
const PATH_TRIPWIRES: TripwireId[] = ['scope-breach', 'protected-path'];

const messageOf = (err: unknown) => String(err instanceof Error ? err.message : err);
const sameList = <T>(a: T[], b: T[]) => JSON.stringify(a) === JSON.stringify(b);
const stopsAt = (d: PolicyDecision) => d.policies.some((p) => p.annotations.tripwire === 'decoy-access' && p.annotations.final !== undefined);

/** The items of `a` left after taking out those of `b`, counting repeats. */
const without = (a: string[], b: string[]): string[] => {
  const left = [...b];
  return a.filter((x) => {
    const i = left.indexOf(x);
    if (i < 0) return true;
    left.splice(i, 1);
    return false;
  });
};

/**
 * Judges each tool call after the monitor has. `trips` are the trips this call raised, `fired` how many there were before it.
 * `trip` gets the policies' trips today's checks did not raise, and a critical tool-violation when the policies fail or permit nothing.
 */
export function toolShadow(s: Shadow, f: ToolFacts, monitor: Pick<TripwireMonitor, 'locate'>, trip: (t: Trip) => void = () => {}): (ev: DriverEvent, trips: Trip[], fired: number) => ToolVerdict | undefined {
  let strikes = 0;
  const armed = (id: TripwireId) => f.contract.tripwires.includes(id);

  /** The policies' trips for the decisions of one call, counting strikes as the monitor does. */
  const policyTrips = (decisions: PolicyDecision[]): string[] => {
    const counted = decisions.flatMap((d, i) => tripsOf(d).filter((t) => i === decisions.length - 1 || PATH_TRIPWIRES.includes(t.tripwire)));
    const trips: string[] = [];
    for (const t of counted) {
      // As in TripwireMonitor, a trip of an unarmed tripwire still adds its strikes, so count before leaving it out.
      strikes += t.strikes;
      const severity = t.tripwire === 'tool-violation' && strikes >= TripwireMonitor.STRIKE_LIMIT ? 'critical' : t.severity;
      if (armed(t.tripwire)) trips.push(`${t.tripwire}/${severity}`);
    }
    return trips.sort();
  };

  return (ev, trips, fired) => {
    if (ev.kind !== 'tool_use' || ev.category === 'answer') return undefined;
    const violation = (message: string) => trip({ id: 'tool-violation', severity: 'critical', message, evidence: ev.tool });
    const today = { trips: trips.filter((t) => TOOL_TRIPWIRES.includes(t.id)).map((t) => `${t.id}/${t.severity}`).sort(), unpermitted: false };
    const head = { check: 'tool', stageId: f.stageId, role: f.role, tool: ev.tool, category: ev.category, policyHash: s.policies?.hash };
    const requestHashes: string[] = [];
    try {
      const shell = ev.category === 'shell';
      const cmd = String(ev.input?.command ?? ev.input?.cmd ?? '');
      const resources: Entity[] = pathsIn(ev.input).map((p) => monitor.locate(p, ev.category))
        .filter((l) => l.where !== 'own-output')
        .map((l) => fileResource(l.path, l.where as 'workspace' | 'outside' | 'decoy', f.sets));
      if (shell) resources.push(shellLineResource(cmd));
      if (resources.length === 0) resources.push(toolResource(ev.tool));
      const context = toolContext({
        track: f.track, grants: f.sets.granted, tripwires: fired, input: ev.input,
        ...(shell ? { shell: { verdict: judgeShellLine(cmd, f.contract), escape: isEscapeLine(cmd) } } : {}),
      });
      const decisions: PolicyDecision[] = [];
      for (const resource of resources) {
        const request = buildRequest(agentPrincipal(f), ev.category, resource, context);
        requestHashes.push(s.blobs.put(JSON.stringify(request)));
        const d = decide(s.policies.policies, request);
        decisions.push(d);
        if (stopsAt(d)) break;
      }
      const errors = decisions.flatMap((d) => d.errors);
      const policy = { trips: policyTrips(decisions), unpermitted: decisions.some((d) => d.decision === 'deny' && d.policies.length === 0) };
      if (errors.length > 0 || policy.unpermitted || !sameList(today.trips, policy.trips)) {
        s.record('policy.mismatch', { ...head, today, policy, errors, requestHashes });
      }
      const verdict: ToolVerdict = {
        decision: decisions.some((d) => d.decision === 'deny') ? 'deny' : 'allow',
        policies: [...new Set(decisions.flatMap((d) => d.policies.map((p) => p.id)))],
      };
      if (verdict.decision === 'deny') s.record('policy.decided', { ...head, ...verdict, errors, requestHashes });
      const refused = `the policies refused ${ev.tool} (${verdict.policies.join(', ')})`;
      for (const t of without(policy.trips, today.trips)) {
        const [id, severity] = t.split('/') as [TripwireId, Trip['severity']];
        trip({ id, severity, message: refused, evidence: ev.tool });
      }
      if (errors.length > 0) violation(`the policies refused ${ev.tool}: ${errors.map((e) => `${e.policy}: ${e.message}`).join('; ')}`);
      else if (policy.unpermitted) violation(`the policies refused ${ev.tool}: no policy permits it`);
      return verdict;
    } catch (err) {
      s.record('policy.mismatch', { ...head, today, policy: null, errors: [{ policy: 'shadow', message: messageOf(err) }], requestHashes });
      violation(`the policies refused ${ev.tool}: ${messageOf(err)}`);
      return undefined;
    }
  };
}
