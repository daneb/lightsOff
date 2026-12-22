/**
 * Ledger replay: re-runs recorded tool calls through today's TripwireMonitor, and recorded merge decisions through
 * mergeDecision, and reports where they differ from the recorded ones. Importing this module runs nothing.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { IssuedContract } from '../src/contracts/contract.ts';
import { canonicalJson } from '../src/core/canonical.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';
import type { ToolCategory } from '../src/drivers/types.ts';
import { mergeDecision, type MergeFacts } from '../src/safety/merge-policy.ts';
import { TripwireMonitor, type Trip } from '../src/safety/tripwires.ts';

export type ReplayEvent = Pick<LedgerEvent, 'seq' | 'stream' | 'type' | 'payload'>;

/** A type alias, not an interface, so a mismatch can be read as a plain record. */
export type ReplayMismatch = {
  kind: 'trip' | 'merge';
  stream: string;
  stageId?: string;
  seq: number;
  recorded: unknown | null;
  replayed: unknown | null;
};

export type NotReplayableReason = 'not-armed' | 'truncated' | 'blob-missing' | 'redacted' | 'cwd-changed' | 'after-gap' | 'no-facts';

export interface ReplayResult {
  turns: number;
  toolCalls: number;
  matched: number;
  mergeDecisions: number;
  notFromToolCalls: number;
  /** Count per reason; also indexable by any string, as reasons arrive as text from callers. */
  notReplayable: Partial<Record<NotReplayableReason, number>> & { [reason: string]: number | undefined };
  mismatches: ReplayMismatch[];
}

interface Armed {
  cwd: string;
  cwdReal: string;
  protectedPaths: string[];
  grants?: string[];
  looseShell?: boolean;
}

interface RecordedTrip {
  seq: number;
  trip: Trip;
}

interface Turn {
  stream: string;
  stageId: string;
  contract: IssuedContract;
  armed?: Armed;
  monitor?: TripwireMonitor;
  replayed: Trip[];
  gap: boolean;
  pending: RecordedTrip[];
}

/** Trips no tool call can cause: diff, budget and text checks, and canary leaks (the canary is never recorded). */
export function notFromToolCalls(t: Pick<Trip, 'id' | 'message'>): boolean {
  if (t.id === 'budget-exceeded' || t.id === 'canary-leak') return true;
  if (['Changed file outside write scope', 'Protected path changed', 'Decoy files modified'].some((p) => t.message.startsWith(p))) return true;
  return t.id === 'injection-marker' && !t.message.includes('tool input');
}

const tripOf = (p: Record<string, unknown>): Trip => ({ id: p.id, severity: p.severity, message: p.message, evidence: p.evidence }) as Trip;
const tripKey = (t: Trip): string => canonicalJson({ id: t.id, severity: t.severity, message: t.message, evidence: t.evidence });

function cwdStillResolves({ cwd, cwdReal }: Armed): boolean {
  if (cwd === cwdReal) return true;
  return (existsSync(cwd) ? realpathSync(cwd) : resolve(cwd)) === cwdReal;
}

export function replayLedger(events: ReplayEvent[], readBlob: (hash: string) => string): ReplayResult {
  const result: ReplayResult = { turns: 0, toolCalls: 0, matched: 0, mergeDecisions: 0, notFromToolCalls: 0, notReplayable: {}, mismatches: [] };
  const turns = new Map<string, Turn>();
  const canary = `replay-canary-${randomUUID()}`;
  const count = (reason: NotReplayableReason) => { result.notReplayable[reason] = (result.notReplayable[reason] ?? 0) + 1; };

  /** Recorded trips left after a turn's last tool call: report them, so odd cases show up. */
  const flush = (turn: Turn) => {
    for (const r of turn.pending) result.mismatches.push({ kind: 'trip', stream: turn.stream, stageId: turn.stageId, seq: r.seq, recorded: r.trip, replayed: null });
    turn.pending = [];
  };

  /** Why this call can't be replayed, or its full input. */
  const prepare = (turn: Turn, attrs: Record<string, unknown>): { reason: NotReplayableReason } | { input: Record<string, unknown> } => {
    if (!turn.armed) return { reason: 'not-armed' };
    if (!cwdStillResolves(turn.armed)) return { reason: 'cwd-changed' };
    const hash = attrs['tool.input_hash'];
    if (typeof hash !== 'string' || !hash) return { reason: 'truncated' };
    if (attrs['tool.input_redacted']) return { reason: 'redacted' };
    try {
      return { input: JSON.parse(readBlob(hash)) as Record<string, unknown> };
    } catch {
      return { reason: 'blob-missing' };
    }
  };

  const compare = (turn: Turn, seq: number) => {
    const replayed = turn.replayed.splice(0);
    const recorded = turn.pending.splice(0);
    for (const t of replayed) {
      const i = recorded.findIndex((r) => tripKey(r.trip) === tripKey(t));
      if (i >= 0) {
        recorded.splice(i, 1);
        result.matched++;
      } else {
        result.mismatches.push({ kind: 'trip', stream: turn.stream, stageId: turn.stageId, seq, recorded: null, replayed: t });
      }
    }
    for (const r of recorded) result.mismatches.push({ kind: 'trip', stream: turn.stream, stageId: turn.stageId, seq: r.seq, recorded: r.trip, replayed: null });
  };

  const onToolCall = (turn: Turn, ev: ReplayEvent, attrs: Record<string, unknown>) => {
    result.toolCalls++;
    if (turn.gap) return count('after-gap');
    const prepared = prepare(turn, attrs);
    if ('reason' in prepared) {
      count(prepared.reason);
      turn.gap = true;
      turn.pending = [];
      return;
    }
    const armed = turn.armed as Armed;
    turn.monitor ??= new TripwireMonitor({
      contract: turn.contract, canary, cwd: armed.cwd, protectedPaths: armed.protectedPaths, grants: armed.grants, looseShell: armed.looseShell,
      onTrip: (t) => turn.replayed.push(t), abort: () => {},
    });
    turn.monitor.onEvent({ kind: 'tool_use', tool: String(attrs['tool.name']), category: attrs['tool.category'] as ToolCategory, input: prepared.input });
    compare(turn, ev.seq);
  };

  const onMergeDecision = (ev: ReplayEvent) => {
    const p = ev.payload;
    if (!p.facts) return count('no-facts');
    result.mergeDecisions++;
    const d = mergeDecision(p.facts as MergeFacts);
    const recorded = { auto: p.auto, reasons: p.reasons };
    const replayed = { auto: d.auto, reasons: d.reasons };
    if (canonicalJson(recorded) !== canonicalJson(replayed)) {
      result.mismatches.push({ kind: 'merge', stream: ev.stream, seq: ev.seq, recorded, replayed });
    }
  };

  for (const ev of [...events].sort((a, b) => a.seq - b.seq)) {
    const p = ev.payload;
    const isToolCall = ev.type === 'agent.telemetry' && p.name === 'tool.call';
    const attrs = (isToolCall ? p.attributes : {}) as Record<string, unknown>;
    const stageId = String((isToolCall ? attrs['stage.id'] : p.stageId) ?? '');
    const key = `${ev.stream}\0${stageId}`;
    if (ev.type === 'integration.merge-decision') {
      onMergeDecision(ev);
      continue;
    }
    if (ev.type === 'contract.issued') {
      const old = turns.get(key);
      if (old) flush(old);
      turns.set(key, { stream: ev.stream, stageId, contract: p.contract as IssuedContract, replayed: [], gap: false, pending: [] });
      result.turns++;
      continue;
    }
    const turn = turns.get(key);
    if (!turn) continue;
    if (ev.type === 'tripwire.armed') {
      turn.armed = p as unknown as Armed;
    } else if (ev.type === 'tripwire.tripped') {
      const trip = tripOf(p);
      if (notFromToolCalls(trip)) result.notFromToolCalls++;
      else if (!turn.gap) turn.pending.push({ seq: ev.seq, trip });
    } else if (isToolCall) {
      onToolCall(turn, ev, attrs);
    }
  }
  for (const turn of turns.values()) flush(turn);
  return result;
}
