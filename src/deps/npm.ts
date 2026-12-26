import type { FetchJson } from './registry.ts';

const TIMEOUT_MS = 60_000;

/** Fetches a registry URL with the global `fetch`; no redirects, a 60-second timeout, and a JSON body only for 2xx. */
export const npmRegistry: FetchJson = async (url) => {
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  const body: unknown = res.ok ? await res.json() : null;
  return { status: res.status, body };
};
