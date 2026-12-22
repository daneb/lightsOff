import type { FactoryState } from './projections.ts';

/** Pure validation of operator interventions; no I/O. */
export const INTERVENTION_KINDS = ['false-alarm', 'plan-override', 'manual-rebase', 'command-override', 'pr-edited', 'manual-fix', 'other'] as const;
export type InterventionKind = (typeof INTERVENTION_KINDS)[number];

export const MAX_NOTE_LENGTH = 500;

/** A type alias (not an interface) so it stays assignable to the ledger's `Record<string, unknown>` payload. */
export type InterventionPayload = {
  kind: InterventionKind;
  note: string;
  runId?: string;
  workId?: string;
  repoId?: string;
  tripSeq?: number;
  tripwireId?: string;
};

export interface InterventionContext {
  state: Pick<FactoryState, 'runs' | 'works' | 'interventions'>;
  /** The verified manifest; only `repos[].id` is read. */
  manifest: unknown;
  runEvents(runId: string): { seq: number; type: string; payload: unknown }[];
}

export type InterventionResult = { ok: true; payload: InterventionPayload } | { ok: false; status: 400 | 409; error: string };

const fail = (error: string, status: 400 | 409 = 400): InterventionResult => ({ ok: false, status, error });
const isKind = (v: unknown): v is InterventionKind => typeof v === 'string' && (INTERVENTION_KINDS as readonly string[]).includes(v);
const optionalString = (v: unknown): v is string | undefined => v === undefined || typeof v === 'string';

function manifestRepoIds(manifest: unknown): string[] {
  const repos = (manifest as { repos?: { id?: unknown }[] } | null | undefined)?.repos;
  return Array.isArray(repos) ? repos.map((r) => r?.id).filter((id): id is string => typeof id === 'string') : [];
}

export function validateIntervention(body: unknown, ctx: InterventionContext): InterventionResult {
  if (!body || typeof body !== 'object') return fail('body must be an object');
  const b = body as Record<string, unknown>;
  if (!isKind(b.kind)) return fail(`kind must be one of ${INTERVENTION_KINDS.join(', ')}`);
  const note = typeof b.note === 'string' ? b.note.trim() : '';
  if (!note) return fail('note is required');
  if (note.length > MAX_NOTE_LENGTH) return fail(`note must be at most ${MAX_NOTE_LENGTH} characters`);
  const { runId, workId, repoId, tripSeq } = b;
  if (!optionalString(runId) || !optionalString(workId) || !optionalString(repoId)) return fail('runId, workId and repoId must be strings');
  // Own keys only: an inherited name such as "constructor" is not a run, and its event would break every later replay.
  if (runId !== undefined && !Object.hasOwn(ctx.state.runs, runId)) return fail(`unknown run ${runId}`);
  if (workId !== undefined && !Object.hasOwn(ctx.state.works, workId)) return fail(`unknown work ${workId}`);
  if (repoId !== undefined && !manifestRepoIds(ctx.manifest).includes(repoId)) return fail(`unknown repo ${repoId}`);
  if (tripSeq !== undefined && !Number.isInteger(tripSeq)) return fail('tripSeq must be an integer');
  if (b.kind === 'false-alarm' && (runId === undefined || tripSeq === undefined)) return fail('false-alarm requires runId and tripSeq');

  const payload: InterventionPayload = { kind: b.kind, note };
  if (runId !== undefined) payload.runId = runId;
  if (workId !== undefined) payload.workId = workId;
  if (repoId !== undefined) payload.repoId = repoId;
  if (tripSeq === undefined) return { ok: true, payload };

  if (runId === undefined) return fail('tripSeq requires runId');
  const trip = ctx.runEvents(runId).find((e) => e.seq === tripSeq && e.type === 'tripwire.tripped');
  if (!trip) return fail(`seq ${tripSeq} is not a tripwire trip in run ${runId}`);
  payload.tripSeq = tripSeq as number;
  const tripwireId = (trip.payload as { id?: unknown } | null)?.id;
  if (typeof tripwireId === 'string') payload.tripwireId = tripwireId;
  if (b.kind === 'false-alarm' && ctx.state.interventions.some((i) => i.payload.kind === 'false-alarm' && i.payload.runId === runId && i.payload.tripSeq === tripSeq)) {
    return fail(`trip ${tripSeq} in run ${runId} is already marked as a false alarm`, 409);
  }
  return { ok: true, payload };
}
