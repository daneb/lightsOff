import type { LedgerEvent } from '../core/ledger.ts';

type Event = Pick<LedgerEvent, 'type' | 'payload'>;

const TURN = 'agent.output';
const REQUIRED = ['contract.issued', 'context.provided', 'gate.evaluated'] as const;

const stageOf = (e: Event): unknown => e.payload.stageId;

function contextReadable(stageEvents: Event[], read: (hash: string) => string): boolean {
  try {
    for (const e of stageEvents) {
      if (e.type === 'context.provided') read(String(e.payload.contextHash));
    }
    return true;
  } catch {
    return false;
  }
}

function turnTraceable(turn: Event, events: Event[], read: (hash: string) => string): boolean {
  if (!Object.hasOwn(turn.payload, 'output')) return false;
  const stageEvents = events.filter((e) => stageOf(e) === stageOf(turn));
  const hasAll = REQUIRED.every((type) => stageEvents.some((e) => e.type === type));
  return hasAll && contextReadable(stageEvents, read);
}

/** True when every agent turn can be rebuilt from the ledger: contract, context (readable) and gate are recorded. */
export function traceable(events: Event[], read: (hash: string) => string): boolean {
  const turns = events.filter((e) => e.type === TURN);
  return turns.length > 0 && turns.every((turn) => turnTraceable(turn, events, read));
}

/** Sum of `usage.costUsd` over agent turns; missing costs count as 0. Not rounded. */
export function spentUsd(events: Event[]): number {
  return events
    .filter((e) => e.type === TURN)
    .reduce((sum, e) => {
      const usage = e.payload.usage as { costUsd?: unknown } | undefined;
      return sum + (typeof usage?.costUsd === 'number' ? usage.costUsd : 0);
    }, 0);
}
