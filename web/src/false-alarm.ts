// Plain TypeScript (no JSX/React) so Node's test runner can import it directly.

export type PostFn = (path: string, body?: unknown) => Promise<unknown>;
export type FalseAlarmResult = { ok: true } | { ok: false; error: string } | { ok: false; skipped: true };

export const canMarkFalseAlarm = (trip: { seq?: number; falseAlarm?: boolean }): boolean => trip.falseAlarm !== true;

/** Posts a false-alarm intervention; a cancelled (null) or blank note posts nothing. */
export async function markFalseAlarm(post: PostFn, runId: string, tripSeq: number, note: string | null): Promise<FalseAlarmResult> {
  const trimmed = note?.trim() ?? '';
  if (!trimmed) return { ok: false, skipped: true };
  try {
    await post('/api/interventions', { kind: 'false-alarm', runId, tripSeq, note: trimmed });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message ?? String(e) };
  }
}
