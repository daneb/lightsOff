// Plain TypeScript (no JSX/React) so Node's test runner can import it directly.

export type PostFn = (path: string, body?: unknown) => Promise<unknown>;
export type CancelResult = { ok: true } | { ok: false; error: string };

const CANCELLABLE = new Set(['running', 'awaiting-approval']);

export const isCancellable = (status?: string): boolean => CANCELLABLE.has(status ?? '');

export async function cancelRun(post: PostFn, runId: string, reason: string): Promise<CancelResult> {
  try {
    await post(`/api/runs/${runId}/cancel`, { reason });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message ?? String(e) };
  }
}

const TONES: Record<string, string> = { running: 'cyan', passed: 'green', completed: 'green', done: 'green', verified: 'green', failed: 'red', halted: 'red', blocked: 'red', rejected: 'red', cancelled: 'red', 'awaiting-approval': 'amber', 'needs-info': 'amber', 'spec-review': 'amber', queued: 'sky', scoping: 'sky', probing: 'cyan', interviewing: 'violet', 'split-proposed': 'amber', splitting: 'sky', split: 'violet' };

export const statusTone = (s?: string): string => TONES[s ?? ''] ?? 'muted';
