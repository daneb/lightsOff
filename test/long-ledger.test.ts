import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { canonicalJson, GENESIS_HASH, sha256 } from '../src/core/canonical.ts';
import { Ledger } from '../src/core/ledger.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';

type Row = { stream: string; type: string; actor: string; payload: Record<string, unknown> };
const FILLED = 100_000;
const TS = '2026-01-01T00:00:00.000Z';

/** A config whose ledger holds work.created for w1, filler on `factory` up to 100,000 events, then `tail`. */
function longLedger(tail: Row[]): FactoryConfig {
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-long-')), '.factory') });
  const path = join(config.home, 'ledger.db');
  new Ledger(path).close();
  const created: Row = { stream: 'work:w1', type: 'work.created', actor: 'user', payload: { title: 'w1', request: 'a long ledger', repoId: null, mode: 'request', grants: [] } };
  const filler: Row = { stream: 'factory', type: 'filler', actor: 'factory', payload: {} };
  const rows: Row[] = [created, ...Array.from({ length: FILLED - 1 }, () => filler), ...tail];
  const db = new DatabaseSync(path);
  const insert = db.prepare('INSERT INTO events (seq, id, ts, stream, type, actor, payload, payload_hash, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?,?)');
  db.exec('BEGIN');
  let prevHash = GENESIS_HASH;
  rows.forEach((r, i) => {
    const seq = i + 1;
    const payloadJson = canonicalJson(r.payload);
    const payloadHash = sha256(payloadJson);
    const hash = sha256([prevHash, seq, TS, r.stream, r.type, r.actor, payloadHash].join('|'));
    insert.run(seq, `ev_long${seq}`, TS, r.stream, r.type, r.actor, payloadJson, payloadHash, prevHash, hash);
    prevHash = hash;
  });
  db.exec('COMMIT');
  db.close();
  return config;
}

test('AC1: boot projects events beyond the first 100,000', { timeout: 120_000 }, async () => {
  const config = longLedger([
    { stream: 'work:w1', type: 'work.dispatched', actor: 'agent:supervisor', payload: { runId: 'r1' } },
    { stream: 'work:w1', type: 'work.finished', actor: 'factory', payload: { runId: 'r1', status: 'done' } },
  ]);
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));

  const result = factory.boot();
  await factory.idle();

  assert.deepEqual(result, { chainOk: true });
  assert.equal(factory.projector.state.works.w1?.status, 'done');
  assert.deepEqual(factory.projector.state.works.w1?.runIds, ['r1']); // from event 100,001, the first of the second page
  assert.equal(factory.projector.state.head.seq, factory.deps.ledger.head.seq);
});

test('AC2: an orphaned quota hold beyond the first 100,000 events is closed on boot', { timeout: 120_000 }, async () => {
  const config = longLedger([
    { stream: 'factory', type: 'factory.quota.held', actor: 'factory', payload: { until: '2026-01-01T01:00:00.000Z' } },
  ]);
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));

  factory.boot();
  await factory.idle();

  const released = factory.deps.ledger.stream('factory').filter((e) => e.type === 'factory.quota.released');
  assert.equal(released.length, 1);
});
