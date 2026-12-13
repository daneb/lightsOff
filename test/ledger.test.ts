import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Ledger } from '../src/core/ledger.ts';
import { BlobStore } from '../src/core/blobs.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'lightsoff-'));

test('appends hash-chained events and verifies the chain', () => {
  const l = new Ledger(':memory:');
  const a = l.append({ stream: 's', type: 't.one', actor: 'user', payload: { n: 1 } });
  const b = l.append({ stream: 's', type: 't.two', actor: 'user', payload: { n: 2 } });
  assert.equal(b.prevHash, a.hash);
  assert.deepEqual(l.verifyChain(), { ok: true, count: 2, head: b.hash });
});

test('rejects UPDATE and DELETE (append-only)', () => {
  const path = join(tmp(), 'l.db');
  const l = new Ledger(path);
  l.append({ stream: 's', type: 't', actor: 'user', payload: { secret: false } });
  l.close();
  const db = new DatabaseSync(path);
  assert.throws(() => db.exec(`UPDATE events SET payload='{"secret":true}'`), /append-only/);
  assert.throws(() => db.exec('DELETE FROM events'), /append-only/);
});

test('detects tampering even if triggers are dropped', () => {
  const path = join(tmp(), 'l.db');
  const l = new Ledger(path);
  l.append({ stream: 's', type: 't', actor: 'user', payload: { amount: 1 } });
  l.append({ stream: 's', type: 't', actor: 'user', payload: { amount: 2 } });
  l.close();
  const db = new DatabaseSync(path);
  db.exec('DROP TRIGGER events_no_update');
  db.exec(`UPDATE events SET payload='{"amount":999}' WHERE seq=1`);
  db.close();
  const v = new Ledger(path).verifyChain();
  assert.equal(v.ok, false);
  assert.equal(v.brokenAt, 1);
  assert.equal(v.reason, 'payload hash mismatch');
});

test('blob store is content-addressed and write-once', () => {
  const b = new BlobStore(tmp());
  const h = b.put('hello');
  assert.equal(b.put('hello'), h);
  assert.equal(b.get(h), 'hello');
  assert.throws(() => b.get('../../etc/passwd'), /invalid blob hash/);
});
