// Plain TypeScript (no JSX/React) so Node's test runner can import it directly.

export type GetFn = (path: string) => Promise<any>;
export type FullTextResult = { ok: true; text: string } | { ok: false; error: string };

/** Hash of the stored full text of a telemetry event: a tool call always has one, other texts only when the ledger keeps just their start. */
export function fullTextHash(payload: any): string | undefined {
  const hash = payload?.attributes?.['tool.input_hash'] ?? payload?.attributes?.text_hash;
  return typeof hash === 'string' ? hash : undefined;
}

/** A tool call's input is stored as JSON: show one field after the other, with real line breaks. Anything else stays as it is. */
export function readable(content: string): string {
  let value: unknown;
  try { value = JSON.parse(content); } catch { return content; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return content;
  return Object.entries(value).map(([key, v]) => {
    const text = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
    return text.includes('\n') ? `${key}:\n${text}` : `${key}: ${text}`;
  }).join('\n');
}

export async function loadFullText(get: GetFn, hash: string): Promise<FullTextResult> {
  try {
    return { ok: true, text: readable((await get(`/api/blobs/${hash}`)).content) };
  } catch (e) {
    return { ok: false, error: (e as Error).message ?? String(e) };
  }
}
