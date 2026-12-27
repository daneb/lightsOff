import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { loadWork } from '../src/agents/supervisor.ts';
import { BlobStore } from '../src/core/blobs.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { Ledger } from '../src/core/ledger.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import { snapshot } from './fixtures/ledgers/snapshot.ts';

/** Ledgers written by older versions of lightsOff must keep working in this one. test/fixtures/ledgers/README.md says how to add one. */
const T = { timeout: 60_000 };
const FIXTURES = join(import.meta.dirname, 'fixtures/ledgers');
const REPLAY = join(import.meta.dirname, '..', 'scripts/replay.ts');
const versions = readdirSync(FIXTURES, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

/** The first version didn't record what the replay needs to judge a tool call. Every later one does. */
const NOT_REPLAYABLE: Record<string, Record<string, number>> = { '2026-12-13-90facaa': { 'not-armed': 6, 'after-gap': 5 } };

/** A new factory home with the ledger and blobs of one fixture, and what its own version showed. */
function restore(version: string) {
  const read = (file: string) => readFileSync(join(FIXTURES, version, file), 'utf8');
  const home = join(mkdtempSync(join(tmpdir(), 'lightsoff-upgrade-')), '.factory');
  mkdirSync(home);
  const db = new DatabaseSync(join(home, 'ledger.db'));
  db.exec(`BEGIN;\n${read('ledger.sql')}\nCOMMIT;`);
  db.close();
  const blobs = new BlobStore(join(home, 'blobs', 'sha256'));
  for (const [hash, text] of Object.entries(JSON.parse(read('blobs.json')) as Record<string, string>)) assert.equal(blobs.put(text), hash);
  return { home, expected: JSON.parse(read('expected.json')) as ReturnType<typeof snapshot> };
}

function boot(home: string) {
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home });
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  return { factory, chainOk: factory.boot().chainOk };
}

test('there are ledgers of older versions to check', T, () => {
  assert.ok(versions.length >= 2, `found ${versions.join(', ') || 'none'}`);
});

for (const version of versions) {
  test(`${version}: the ledger opens and its chain verifies`, T, () => {
    const { home, expected } = restore(version);
    const ledger = new Ledger(join(home, 'ledger.db'));
    assert.deepEqual(ledger.verifyChain(), { ok: true, count: expected.head.seq, head: expected.head.hash });
    ledger.close();
  });

  test(`${version}: the factory starts on it and shows the same history`, T, () => {
    const { home, expected } = restore(version);
    const { factory, chainOk } = boot(home);
    assert.equal(chainOk, true);
    const { head: _, ...shown } = snapshot(factory.projector.state); // starting up adds events, so the head moves on
    const { head, ...before } = expected;
    assert.deepEqual(shown, before);
    for (const w of expected.works) assert.equal(loadWork(factory.deps, w.id)?.status, w.status);

    const { ledger } = factory.deps;
    assert.ok(ledger.head.seq > head.seq);
    assert.equal(ledger.all(head.seq - 1, 1)[0]?.hash, head.hash); // the old events are still there, unchanged
    assert.equal(ledger.verifyChain().ok, true);
    ledger.close();
  });

  test(`${version}: the replay finds no different decisions`, T, () => {
    const { home, expected } = restore(version);
    const result = JSON.parse(execFileSync(process.execPath, [REPLAY, '--json', '--home', home], { encoding: 'utf8' }));
    assert.deepEqual(result.mismatches, []);
    assert.equal(result.toolCalls, expected.runs.flatMap((r) => r.stages).reduce((sum, s) => sum + s.tools, 0));
    assert.deepEqual(result.notReplayable, NOT_REPLAYABLE[version] ?? {});
  });
}
