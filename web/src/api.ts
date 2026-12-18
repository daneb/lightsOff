import { useEffect, useRef, useState } from 'react';
import { formatDuration } from './components/ui';

export interface LedgerEvent {
  seq: number;
  id: string;
  ts: string;
  stream: string;
  type: string;
  actor: string;
  payload: any;
  hash: string;
  prevHash: string;
}

let token: string | null = null;
async function getToken(): Promise<string> {
  if (!token) token = (await (await fetch('/api/session')).json()).token;
  return token!;
}

/** Thrown by get/post on a non-2xx response; carries the HTTP status so callers can branch on it. */
export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function get<T = any>(path: string): Promise<T> {
  const r = await fetch(path);
  if (!r.ok) throw new ApiError((await r.json().catch(() => ({}))).error ?? r.statusText, r.status);
  return r.json();
}

export async function post<T = any>(path: string, body: unknown = {}): Promise<T> {
  const send = async () => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-factory-token': await getToken() }, body: JSON.stringify(body) });
  let r = await send();
  if (r.status === 403) {
    // The server issues a new token on every start; a page left open across a restart holds a stale one.
    token = null;
    r = await send();
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(data.error ?? r.statusText, r.status);
  return data;
}

/** Snapshot state + live ledger tail over SSE. State is re-fetched (debounced) on every event. */
export function useFactory() {
  const [state, setState] = useState<any>(null);
  const [feed, setFeed] = useState<LedgerEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    let closed = false;
    const refresh = () => get('/api/state').then((s) => !closed && setState(s)).catch(() => {});
    refresh();
    get<LedgerEvent[]>('/api/ledger?limit=150').then((ev) => !closed && setFeed(ev.reverse())).catch(() => {});
    const es = new EventSource('/api/stream');
    es.addEventListener('hello', () => setConnected(true));
    es.addEventListener('ledger', (m) => {
      const ev = JSON.parse((m as MessageEvent).data) as LedgerEvent;
      setFeed((f) => [ev, ...f].slice(0, 300));
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(refresh, 120);
    });
    es.onerror = () => setConnected(false);
    es.onopen = () => setConnected(true);
    return () => { closed = true; es.close(); };
  }, []);

  return { state, feed, connected };
}

export function useHashRoute(): [string[], (path: string) => void] {
  const parse = () => (location.hash.replace(/^#\/?/, '') || 'command').split('/');
  const [route, setRoute] = useState(parse);
  useEffect(() => {
    const on = () => setRoute(parse());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return [route, (p) => { location.hash = `#/${p}`; }];
}

export function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), intervalMs); return () => clearInterval(t); }, [intervalMs]);
  return now;
}

export const short = (h?: string, n = 10) => (h ? h.slice(0, n) : '—');
export const elapsed = (from: string, to?: string | number) => {
  const ms = (typeof to === 'number' ? to : to ? Date.parse(to) : Date.now()) - Date.parse(from);
  return formatDuration(ms);
};
/** Final durationMs once the run has ended, otherwise the live elapsed time since startedAt. */
export const runDuration = (r: { startedAt: string; durationMs?: number }) => (r.durationMs !== undefined ? formatDuration(r.durationMs) : elapsed(r.startedAt));
export const timeOf = (ts: string) => new Date(ts).toLocaleTimeString([], { hour12: false });
