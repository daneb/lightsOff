import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonicalJson, GENESIS_HASH, newId, sha256 } from './canonical.ts';

/**
 * The immutable store. Every step of the factory is one event in an append-only,
 * SHA-256 hash-chained SQLite table. UPDATE and DELETE are rejected by triggers;
 * `verifyChain()` recomputes every link.
 */
export interface LedgerEvent<P = Record<string, unknown>> {
  seq: number;
  id: string;
  ts: string;
  stream: string; // e.g. "env", "work:<id>", "run:<id>", "factory"
  type: string; // e.g. "work.created", "stage.started", "tripwire.tripped"
  actor: string; // "user", "factory", "agent:<role>", "driver:<name>"
  payload: P;
  payloadHash: string;
  prevHash: string;
  hash: string;
}

export interface AppendInput<P = Record<string, unknown>> {
  stream: string;
  type: string;
  actor: string;
  payload: P;
}

export type LedgerListener = (event: LedgerEvent) => void;

export interface ChainVerification {
  ok: boolean;
  count: number;
  head: string;
  brokenAt?: number;
  reason?: string;
}

function linkHash(prevHash: string, seq: number, ts: string, stream: string, type: string, actor: string, payloadHash: string): string {
  return sha256([prevHash, seq, ts, stream, type, actor, payloadHash].join('|'));
}

export class Ledger {
  readonly #db: DatabaseSync;
  readonly #listeners = new Set<LedgerListener>();
  #head: { seq: number; hash: string };

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS events (
        seq          INTEGER PRIMARY KEY,
        id           TEXT NOT NULL UNIQUE,
        ts           TEXT NOT NULL,
        stream       TEXT NOT NULL,
        type         TEXT NOT NULL,
        actor        TEXT NOT NULL,
        payload      TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        prev_hash    TEXT NOT NULL,
        hash         TEXT NOT NULL UNIQUE
      );
      CREATE INDEX IF NOT EXISTS events_stream ON events(stream, seq);
      CREATE INDEX IF NOT EXISTS events_type ON events(type, seq);
      CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
        BEGIN SELECT RAISE(ABORT, 'ledger is append-only: UPDATE rejected'); END;
      CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
        BEGIN SELECT RAISE(ABORT, 'ledger is append-only: DELETE rejected'); END;
    `);
    const last = this.#db.prepare('SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1').get() as
      | { seq: number; hash: string }
      | undefined;
    this.#head = last ? { seq: Number(last.seq), hash: String(last.hash) } : { seq: 0, hash: GENESIS_HASH };
  }

  get head(): { seq: number; hash: string } {
    return { ...this.#head };
  }

  append<P extends Record<string, unknown>>(input: AppendInput<P>): LedgerEvent<P> {
    // The database, not memory, is the source of truth for the head. If another process appended
    // (it shouldn't: the server holds a lock), link onto the real head and replay those events to
    // listeners, instead of colliding on `seq`.
    this.#db.exec('BEGIN IMMEDIATE');
    let event: LedgerEvent<P>;
    let foreign: LedgerEvent[] = [];
    try {
      const last = this.#db.prepare('SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1').get() as { seq: number; hash: string } | undefined;
      const dbHead = last ? { seq: Number(last.seq), hash: String(last.hash) } : { seq: 0, hash: GENESIS_HASH };
      if (dbHead.seq !== this.#head.seq) {
        foreign = this.#rows('SELECT * FROM events WHERE seq > ? ORDER BY seq', this.#head.seq);
        this.#head = dbHead;
      }
      const seq = this.#head.seq + 1;
      const ts = new Date().toISOString();
      const id = newId('ev');
      const payloadJson = canonicalJson(input.payload);
      const payloadHash = sha256(payloadJson);
      const prevHash = this.#head.hash;
      const hash = linkHash(prevHash, seq, ts, input.stream, input.type, input.actor, payloadHash);
      this.#db
        .prepare(
          'INSERT INTO events (seq, id, ts, stream, type, actor, payload, payload_hash, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?,?)',
        )
        .run(seq, id, ts, input.stream, input.type, input.actor, payloadJson, payloadHash, prevHash, hash);
      this.#db.exec('COMMIT');
      this.#head = { seq, hash };
      event = { seq, id, ts, stream: input.stream, type: input.type, actor: input.actor, payload: input.payload, payloadHash, prevHash, hash };
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
    for (const e of [...foreign, event as LedgerEvent]) {
      for (const listener of this.#listeners) {
        try {
          listener(e);
        } catch {
          /* listeners must never break the write path */
        }
      }
    }
    return event;
  }

  subscribe(listener: LedgerListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #rows(sql: string, ...params: (string | number)[]): LedgerEvent[] {
    const rows = this.#db.prepare(sql).all(...params) as Record<string, unknown>[];
    return rows.map((r) => ({
      seq: Number(r.seq),
      id: String(r.id),
      ts: String(r.ts),
      stream: String(r.stream),
      type: String(r.type),
      actor: String(r.actor),
      payload: JSON.parse(String(r.payload)),
      payloadHash: String(r.payload_hash),
      prevHash: String(r.prev_hash),
      hash: String(r.hash),
    }));
  }

  all(afterSeq = 0, limit = 100_000): LedgerEvent[] {
    return this.#rows('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?', afterSeq, limit);
  }

  stream(stream: string): LedgerEvent[] {
    return this.#rows('SELECT * FROM events WHERE stream = ? ORDER BY seq', stream);
  }

  streamPrefix(prefix: string): LedgerEvent[] {
    return this.#rows("SELECT * FROM events WHERE stream LIKE ? ESCAPE '\\' ORDER BY seq", prefix.replace(/[%_\\]/g, '\\$&') + '%');
  }

  recent(limit = 200): LedgerEvent[] {
    return this.#rows('SELECT * FROM (SELECT * FROM events ORDER BY seq DESC LIMIT ?) ORDER BY seq', limit);
  }

  /** Recompute every payload hash and chain link from genesis. */
  verifyChain(): ChainVerification {
    let prev = GENESIS_HASH;
    let count = 0;
    const stmt = this.#db.prepare('SELECT * FROM events ORDER BY seq');
    for (const r of stmt.iterate() as Iterable<Record<string, unknown>>) {
      const seq = Number(r.seq);
      count++;
      if (seq !== count) return { ok: false, count, head: prev, brokenAt: seq, reason: 'sequence gap' };
      const payloadHash = sha256(String(r.payload));
      if (payloadHash !== r.payload_hash) return { ok: false, count, head: prev, brokenAt: seq, reason: 'payload hash mismatch' };
      if (r.prev_hash !== prev) return { ok: false, count, head: prev, brokenAt: seq, reason: 'broken link' };
      const expected = linkHash(prev, seq, String(r.ts), String(r.stream), String(r.type), String(r.actor), payloadHash);
      if (expected !== r.hash) return { ok: false, count, head: prev, brokenAt: seq, reason: 'link hash mismatch' };
      prev = expected;
    }
    return { ok: true, count, head: prev };
  }

  close(): void {
    this.#db.close();
  }
}
