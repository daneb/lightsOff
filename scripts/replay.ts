/**
 * Ledger replay: re-runs recorded tool calls through today's TripwireMonitor, and recorded merge decisions through
 * mergeDecision, and reports where they differ from the recorded ones. Importing this module runs nothing.
 */
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { shadowMerge, type Shadow } from '../src/agents/shadow.ts';
import { toolShadow, type ToolVerdict } from '../src/agents/shadow-tools.ts';
import type { IssuedContract } from '../src/contracts/contract.ts';
import { canonicalJson } from '../src/core/canonical.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';
import type { DriverEvent, ToolCategory } from '../src/drivers/types.ts';
import { mergeDecision, type MergeFacts } from '../src/safety/merge-policy.ts';
import { loadPolicies, type PolicySet } from '../src/safety/policy/load.ts';
import { TripwireMonitor, type Trip } from '../src/safety/tripwires.ts';

export type ReplayEvent = Pick<LedgerEvent, 'seq' | 'stream' | 'type' | 'payload'>;

/** A type alias, not an interface, so a mismatch can be read as a plain record. */
export type ReplayMismatch = {
  kind: 'trip' | 'merge' | 'policy';
  stream: string;
  stageId?: string;
  seq: number;
  recorded: unknown | null;
  replayed: unknown | null;
};

export type NotReplayableReason = 'not-armed' | 'truncated' | 'blob-missing' | 'redacted' | 'cwd-changed' | 'after-gap' | 'no-facts' | 'no-policy-facts';

export interface ReplayResult {
  turns: number;
  toolCalls: number;
  matched: number;
  /** Tool calls whose recorded policy decision was judged again. */
  policyDecisions: number;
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
  track?: string;
  testGlobs?: string[];
  criticalPaths?: string[];
}

type JudgeTool = (ev: DriverEvent, trips: Trip[], fired: number) => ToolVerdict | undefined;

interface RecordedTrip {
  seq: number;
  trip: Trip;
}

interface Turn {
  stream: string;
  stageId: string;
  contract: IssuedContract;
  driver: string;
  armed?: Armed;
  monitor?: TripwireMonitor;
  judge?: JudgeTool;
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

const hasPolicyFacts = (a: Armed): boolean => typeof a.track === 'string' && Array.isArray(a.testGlobs) && Array.isArray(a.criticalPaths);

export function replayLedger(events: ReplayEvent[], readBlob: (hash: string) => string, policies: PolicySet = loadPolicies()): ReplayResult {
  const result: ReplayResult = { turns: 0, toolCalls: 0, matched: 0, policyDecisions: 0, mergeDecisions: 0, notFromToolCalls: 0, notReplayable: {}, mismatches: [] };
  // Stores and records nothing: the replay changes nothing in the ledger or the blobs.
  const shadow: Shadow = { policies, blobs: { put: () => '' }, record: () => {} };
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
    const monitor = turn.monitor;
    const call: DriverEvent = { kind: 'tool_use', tool: String(attrs['tool.name']), category: attrs['tool.category'] as ToolCategory, input: prepared.input };
    const before = monitor.trips.length;
    monitor.onEvent(call);
    if ('policy.decision' in attrs) {
      if (hasPolicyFacts(armed)) judgePolicy(turn, ev.seq, attrs, monitor.trips.slice(before), before, call);
      else count('no-policy-facts');
    }
    compare(turn, ev.seq);
  };

  /** Asks the policies about one call as runtime.ts did; their trips go to the turn's monitor. */
  const judgePolicy = (turn: Turn, seq: number, attrs: Record<string, unknown>, trips: Trip[], fired: number, call: DriverEvent) => {
    const armed = turn.armed as Armed, monitor = turn.monitor as TripwireMonitor, contract = turn.contract;
    turn.judge ??= toolShadow(shadow, {
      runId: turn.stream.replace(/^run:/, ''), stageId: turn.stageId, role: contract.role, driver: turn.driver, looseShell: armed.looseShell ?? false,
      track: armed.track as string, contract,
      sets: { write: contract.fs.write, protected: armed.protectedPaths, granted: armed.grants ?? [], tests: armed.testGlobs as string[], critical: armed.criticalPaths as string[] },
    }, monitor, (t) => monitor.trip(t));
    result.policyDecisions++;
    const verdict = turn.judge(call, trips, fired);
    const recorded = { decision: attrs['policy.decision'], policies: attrs['policy.ids'] };
    const replayed = verdict ? { decision: verdict.decision, policies: verdict.policies } : null;
    if (canonicalJson(recorded) !== canonicalJson(replayed)) {
      result.mismatches.push({ kind: 'policy', stream: turn.stream, stageId: turn.stageId, seq, recorded, replayed });
    }
  };

  const onMergeDecision = (ev: ReplayEvent) => {
    const p = ev.payload;
    if (!p.facts) return count('no-facts');
    result.mergeDecisions++;
    const facts = p.facts as MergeFacts;
    const withPolicies = 'policies' in p;
    const d = withPolicies ? shadowMerge(shadow, String(p.prUrl ?? ''), facts, mergeDecision(facts)) : mergeDecision(facts);
    const recorded = { auto: p.auto, reasons: p.reasons, ...(withPolicies ? { policies: p.policies } : {}) };
    const replayed = { auto: d.auto, reasons: d.reasons, ...('policies' in d ? { policies: d.policies } : {}) };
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
      turns.set(key, { stream: ev.stream, stageId, contract: p.contract as IssuedContract, driver: String(p.driver ?? ''), replayed: [], gap: false, pending: [] });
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

const REPLAYED_TYPES = ['contract.issued', 'tripwire.armed', 'tripwire.tripped', 'agent.telemetry', 'integration.merge-decision'];
const MISMATCHES_IN_FULL = 20;
const COPY_ATTEMPTS = 20;

/**
 * Reads the replayed events with a read-only connection: no lock, no schema statements, nothing written. Even a
 * read-only reader of a WAL database updates `-shm`, so it reads a copy of the database and its WAL outside `<home>`.
 */
function readLedgerReadOnly(home: string): ReplayEvent[] {
  const path = join(home, 'ledger.db');
  if (!existsSync(path)) throw new Error(`No ledger at ${path}`);
  const dir = mkdtempSync(join(tmpdir(), 'replay-ledger-'));
  try {
    const copy = join(dir, 'ledger.db');
    // A checkpoint between the two copies would lose events without a trace. It writes to the database, so its time shows it.
    for (let attempt = 0; attempt < COPY_ATTEMPTS; attempt++) {
      const before = statSync(path, { bigint: true });
      copyFileSync(path, copy);
      rmSync(`${copy}-wal`, { force: true });
      if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copy}-wal`);
      const after = statSync(path, { bigint: true });
      if (before.mtimeNs === after.mtimeNs && before.size === after.size) return queryEvents(copy);
    }
    throw new Error(`${path} kept changing while it was copied`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function queryEvents(path: string): ReplayEvent[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db
      .prepare('SELECT seq, stream, type, payload FROM events WHERE type IN (SELECT value FROM json_each(?)) ORDER BY seq')
      .all(JSON.stringify(REPLAYED_TYPES)) as { seq: number; stream: string; type: string; payload: string }[];
    return rows.map((r) => ({ seq: Number(r.seq), stream: r.stream, type: r.type, payload: JSON.parse(r.payload) as Record<string, unknown> }));
  } finally {
    db.close();
  }
}

/** Reads blobs straight from `<home>/blobs/sha256` and checks their hash; never creates directories. */
function blobReader(home: string): (hash: string) => string {
  return (hash) => {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Bad blob hash: ${hash}`);
    const bytes = readFileSync(join(home, 'blobs', 'sha256', hash.slice(0, 2), hash.slice(2)));
    if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error(`Blob ${hash} does not match its hash`);
    return bytes.toString('utf8');
  };
}

function summary(r: ReplayResult): string {
  const reasons = Object.entries(r.notReplayable).map(([k, n]) => `${k}=${n}`).join(', ') || 'none';
  const lines = [
    `turns: ${r.turns}`,
    `tool calls: ${r.toolCalls}`,
    `matched trips: ${r.matched}`,
    `policy decisions: ${r.policyDecisions}`,
    `not from tool calls: ${r.notFromToolCalls}`,
    `merge decisions: ${r.mergeDecisions}`,
    `not replayable: ${reasons}`,
    `mismatches: ${r.mismatches.length}`,
  ];
  for (const m of r.mismatches.slice(0, MISMATCHES_IN_FULL)) lines.push(`  ${JSON.stringify(m)}`);
  if (r.mismatches.length > MISMATCHES_IN_FULL) lines.push(`  ... and ${r.mismatches.length - MISMATCHES_IN_FULL} more (use --json for all)`);
  return lines.join('\n');
}

/** Returns the exit code: 0 no mismatches, 1 some, 2 the ledger can't be read. */
function main(argv: string[]): number {
  const { values } = parseArgs({ args: argv, options: { home: { type: 'string', default: '.factory' }, json: { type: 'boolean', default: false } } });
  const home = resolve(values.home);
  let events: ReplayEvent[];
  try {
    events = readLedgerReadOnly(home);
  } catch (e) {
    console.error(`replay: cannot read ledger: ${(e as Error).message}`);
    return 2;
  }
  const result = replayLedger(events, blobReader(home));
  console.log(values.json ? JSON.stringify(result, null, 2) : summary(result));
  return result.mismatches.length > 0 ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
