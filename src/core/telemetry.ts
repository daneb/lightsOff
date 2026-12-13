import { randomBytes } from 'node:crypto';
import type { Ledger } from './ledger.ts';

/**
 * OpenTelemetry-shaped telemetry. Spans are recorded in the ledger (so they are immutable
 * and streamed to the UI) and optionally exported as OTLP/HTTP JSON to a local collector.
 */
export interface SpanContext {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
}

export const newTraceId = () => randomBytes(16).toString('hex');
export const newSpanId = () => randomBytes(8).toString('hex');

export class Telemetry {
  readonly #ledger: Ledger;
  readonly #endpoint?: string;
  readonly #service: string;

  constructor(ledger: Ledger, opts: { otlpEndpoint?: string; serviceName: string }) {
    this.#ledger = ledger;
    this.#endpoint = opts.otlpEndpoint;
    this.#service = opts.serviceName;
  }

  /** A point-in-time agent signal (tool call, tokens, log line). */
  event(stream: string, ctx: SpanContext, name: string, attributes: Record<string, unknown>): void {
    this.#ledger.append({ stream, type: 'agent.telemetry', actor: String(attributes['agent.role'] ? `agent:${attributes['agent.role']}` : 'factory'), payload: { ...ctx, name, attributes } });
  }

  /** Export a finished span to an OTLP/HTTP collector, if configured. Best effort. */
  async exportSpan(ctx: SpanContext, name: string, startMs: number, endMs: number, attributes: Record<string, unknown>, ok: boolean): Promise<void> {
    if (!this.#endpoint) return;
    const attrs = Object.entries(attributes).map(([key, v]) => ({ key, value: typeof v === 'number' ? { doubleValue: v } : typeof v === 'boolean' ? { boolValue: v } : { stringValue: String(v) } }));
    const body = {
      resourceSpans: [{
        resource: { attributes: [{ key: 'service.name', value: { stringValue: this.#service } }] },
        scopeSpans: [{
          scope: { name: 'lightsoff.agents' },
          spans: [{
            traceId: ctx.traceId, spanId: ctx.spanId, parentSpanId: ctx.parentSpanId, name, kind: 1,
            startTimeUnixNano: String(BigInt(startMs) * 1_000_000n), endTimeUnixNano: String(BigInt(endMs) * 1_000_000n),
            attributes: attrs, status: { code: ok ? 1 : 2 },
          }],
        }],
      }],
    };
    try {
      await fetch(`${this.#endpoint.replace(/\/$/, '')}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(3000) });
    } catch {
      /* collector down: the ledger still has everything */
    }
  }
}
