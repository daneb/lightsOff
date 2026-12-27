// Plain TypeScript (no JSX/React) so Node's test runner can import it directly.

import type { PostFn } from './cancel.ts';

export type AcceptPackagesResult = { ok: true; runId: string } | { ok: false; error: string };

/** True only for refused packages on the last run of a failed work. */
export function canAcceptPackages(run: { id: string; packagesRefused?: string[] }, work?: { status: string; runIds: string[] }): boolean {
  if (!run.packagesRefused?.length || work?.status !== 'failed') return false;
  return work.runIds[work.runIds.length - 1] === run.id;
}

export async function acceptPackages(post: PostFn, runId: string): Promise<AcceptPackagesResult> {
  try {
    const res = (await post(`/api/runs/${runId}/accept-packages`)) as { runId: string };
    return { ok: true, runId: res.runId };
  } catch (e) {
    return { ok: false, error: (e as Error).message ?? String(e) };
  }
}
