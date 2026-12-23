import type { TripwireId } from '../../contracts/contract.ts';
import type { Severity } from '../tripwires.ts';
import type { PolicyDecision } from './evaluate.ts';

export interface PolicyTrip { policy: string; tripwire: TripwireId; severity: Severity; strikes: number }

/** The trips a decision calls for, in policy order, stopping after the first policy marked `@final`. */
export function tripsOf(decision: PolicyDecision): PolicyTrip[] {
  if (decision.decision === 'allow') return [];
  const trips: PolicyTrip[] = [];
  for (const { id, annotations } of decision.policies) {
    const { tripwire, severity, strikes } = annotations;
    if (tripwire !== undefined) {
      trips.push({
        policy: id,
        tripwire: tripwire as TripwireId,
        severity: severity as Severity,
        strikes: strikes === undefined ? 0 : Number(strikes),
      });
    }
    if (annotations.final !== undefined) break;
  }
  return trips;
}
