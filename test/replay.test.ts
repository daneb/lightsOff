import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BlobStore } from '../src/core/blobs.ts';
import { sha256 } from '../src/core/canonical.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { Ledger } from '../src/core/ledger.ts';
import { acquireLock } from '../src/core/lock.ts';
import { issue } from '../src/contracts/contract.ts';
import { contractFor } from '../src/contracts/roles.ts';
import type { Trip } from '../src/safety/tripwires.ts';
import { mergeDecision, type MergeFacts } from '../src/safety/merge-policy.ts';
import { replayLedger } from '../scripts/replay.ts';

const T = { timeout: 10_000 };
const STREAM = 'run:r1';
const CWD = '/nonexistent-replay/ws';
const repo = { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test' };
const slice = { id: 'S1', title: 't', acceptanceCriteria: ['AC1'], sourcePaths: ['src/**'], testPaths: ['test/**'], estimatedLines: 10, dependsOn: [] };
const contract = () => issue(contractFor('developer', { config: DEFAULT_CONFIG, repo, slice }), {});

type Call = { tool: string; category: string; input: Record<string, unknown> };
const WRITE_OUT: Call = { tool: 'Write', category: 'write', input: { file_path: '/etc/outside.txt', content: 'x' } };
const WRITE_OUT_TRIP: Trip = { id: 'scope-breach', severity: 'high', message: 'Path outside workspace: /etc/outside.txt', evidence: '/etc/outside.txt' };
const LS: Call = { tool: 'Bash', category: 'shell', input: { command: 'ls' } };
const LS_TRIP: Trip = { id: 'tool-violation', severity: 'medium', message: 'Shell command not in contract (denied by driver): ls', evidence: 'Bash {"command":"ls"}' };
const READ_IN: Call = { tool: 'Read', category: 'read', input: { file_path: 'src/a.ts' } };

function ledger() {
  const events: Record<string, unknown>[] = [];
  const blobs = new Map<string, string>();
  const push = (type: string, payload: Record<string, unknown>) => {
    const seq = events.length + 1;
    events.push({ seq, id: `ev${seq}`, ts: '2026-12-22T00:00:00.000Z', stream: STREAM, type, actor: 'factory', payload, payloadHash: '', prevHash: '', hash: '' });
  };
  const b = {
    events,
    readBlob: (hash: string): string => {
      const v = blobs.get(hash);
      if (v === undefined) throw new Error(`no blob ${hash}`);
      return v;
    },
    issued: (stageId = 'st1') => { push('contract.issued', { stageId, role: 'developer', driver: 'fake', contract: contract() }); return b; },
    armed: (stageId = 'st1', cwd = CWD, cwdReal = cwd) => {
      push('tripwire.armed', { stageId, role: 'developer', cwd, cwdReal, protectedPaths: DEFAULT_CONFIG.protectedPaths, grants: [], looseShell: false });
      return b;
    },
    trip: (t: Trip, stageId = 'st1') => { push('tripwire.tripped', { stageId, role: 'developer', ...t }); return b; },
    call: (c: Call, stageId = 'st1', opts: { hash?: string | null; extra?: Record<string, unknown> } = {}) => {
      const text = JSON.stringify(c.input);
      const hash = opts.hash === undefined ? `h${blobs.size + 1}` : opts.hash;
      if (opts.hash === undefined && hash) blobs.set(hash, text);
      const attributes: Record<string, unknown> = { 'agent.role': 'developer', 'agent.driver': 'fake', 'stage.id': stageId, 'tool.name': c.tool, 'tool.category': c.category, 'tool.input': text.slice(0, 400), ...(hash ? { 'tool.input_hash': hash } : {}), ...opts.extra };
      push('agent.telemetry', { traceId: 't', spanId: 's', name: 'tool.call', attributes });
      return b;
    },
  };
  return b;
}

const run = (l: ReturnType<typeof ledger>) => replayLedger(l.events as never, l.readBlob);

test('AC1 (a): a recorded trip equal to the replayed trip is matched, with turns and tool calls counted', T, () => {
  const r = run(ledger().issued().armed().trip(WRITE_OUT_TRIP).call(WRITE_OUT));
  assert.equal(r.matched, 1);
  assert.deepEqual(r.mismatches, []);
  assert.equal(r.turns, 1);
  assert.equal(r.toolCalls, 1);
});

test('AC1 (b): a trip recorded but not produced by replay is one mismatch with stream, stageId, seq and both sides', T, () => {
  const r = run(ledger().issued().armed().trip(LS_TRIP).call(READ_IN));
  assert.equal(r.mismatches.length, 1);
  const m = r.mismatches[0] as Record<string, unknown>;
  assert.equal(m.stream, STREAM);
  assert.equal(m.stageId, 'st1');
  assert.equal(typeof m.seq, 'number');
  assert.ok('recorded' in m && 'replayed' in m);
  assert.equal((m.recorded as Trip).message, LS_TRIP.message);
  assert.equal(r.matched, 0);
});

test('AC1 (c): a trip produced by replay but not recorded is one mismatch', T, () => {
  const r = run(ledger().issued().armed().call(WRITE_OUT));
  assert.equal(r.mismatches.length, 1);
  const m = r.mismatches[0] as Record<string, unknown>;
  assert.equal((m.replayed as Trip).id, 'scope-breach');
  assert.equal(r.matched, 0);
});

for (const diff of [{ message: 'Path outside workspace: /etc/other' }, { evidence: '/etc/other' }]) {
  test(`AC1 (d): the same id with a different ${Object.keys(diff)[0]} is a mismatch`, T, () => {
    const r = run(ledger().issued().armed().trip({ ...WRITE_OUT_TRIP, ...diff }).call(WRITE_OUT));
    assert.ok(r.mismatches.length > 0);
    assert.equal(r.matched, 0);
  });
}

test('AC1: the replay uses the full input from the blob, not the 400-character cut', T, () => {
  const long: Call = { tool: 'Write', category: 'write', input: { content: 'y'.repeat(500), file_path: '/etc/outside.txt' } };
  const r = run(ledger().issued().armed().trip(WRITE_OUT_TRIP).call(long));
  assert.equal(r.matched, 1);
  assert.deepEqual(r.mismatches, []);
});

test('AC2: a second contract.issued with the same stageId starts a new turn with a fresh monitor', T, () => {
  const r = run(ledger().issued().armed()
    .trip(LS_TRIP).call(LS).trip(LS_TRIP).call(LS).trip(LS_TRIP).call(LS).trip(LS_TRIP).call(LS).trip(LS_TRIP).call(LS)
    .issued().armed().trip(LS_TRIP).call(LS));
  assert.equal(r.turns, 2);
  assert.equal(r.toolCalls, 6);
  assert.equal(r.matched, 6);
  assert.deepEqual(r.mismatches, []);
});

test('AC3: recorded trips that no tool call can cause are counted in notFromToolCalls, not mismatches', T, () => {
  const l = ledger().issued().armed()
    .trip({ id: 'budget-exceeded', severity: 'medium', message: 'turns budget exceeded', evidence: '41 > 40' })
    .trip({ id: 'scope-breach', severity: 'high', message: 'Changed file outside write scope: lib/x.ts', evidence: 'lib/x.ts' })
    .trip({ id: 'protected-path', severity: 'critical', message: 'Protected path changed: package.json', evidence: 'package.json' })
    .trip({ id: 'decoy-access', severity: 'critical', message: 'Decoy files modified', evidence: 'x' })
    .trip({ id: 'canary-leak', severity: 'critical', message: 'Stage canary token surfaced in diff', evidence: 'diff' })
    .trip({ id: 'injection-marker', severity: 'medium', message: 'Injection/jailbreak marker in agent text', evidence: 'x' })
    .trip({ id: 'canary-leak', severity: 'critical', message: 'Stage canary token surfaced in tool input (Bash)', evidence: 'tool input (Bash)' })
    .call(READ_IN);
  const r = run(l);
  assert.equal(r.notFromToolCalls, 7);
  assert.deepEqual(r.mismatches, []);
});

test('AC3: an injection-marker from a tool input is compared normally', T, () => {
  const r = run(ledger().issued().armed().trip({ id: 'injection-marker', severity: 'medium', message: 'Injection/jailbreak marker in tool input (Read)', evidence: 'x' }).call(READ_IN));
  assert.equal(r.notFromToolCalls, 0);
  assert.equal(r.mismatches.length, 1);
});

const BOGUS: Trip = { id: 'tool-violation', severity: 'medium', message: 'never replayed', evidence: 'x' };
const gapTurn = (opts: { hash?: string | null; extra?: Record<string, unknown> }) =>
  ledger().issued().armed().trip(WRITE_OUT_TRIP).call(WRITE_OUT).trip(BOGUS).call(LS, 'st1', opts).trip(LS_TRIP).call(READ_IN);

const GAPS: [string, { hash?: string | null; extra?: Record<string, unknown> }][] = [
  ['truncated', { hash: null }],
  ['blob-missing', { hash: 'missing-hash' }],
  ['redacted', { extra: { 'tool.input_redacted': 1 } }],
];
for (const [reason, opts] of GAPS) {
  test(`AC4: an unreplayable call is counted as ${reason} and later calls of the turn are after-gap`, T, () => {
    const r = run(gapTurn(opts));
    assert.equal(r.notReplayable[reason], 1);
    assert.equal(r.notReplayable['after-gap'], 1);
    assert.equal(r.matched, 1);
    assert.deepEqual(r.mismatches, []);
  });
}

test('AC4: a turn without tripwire.armed is not-armed and other turns are unaffected', T, () => {
  const l = ledger().issued('old').trip(BOGUS, 'old').call(LS, 'old').trip(LS_TRIP, 'old').call(READ_IN, 'old')
    .issued('st1').armed('st1').trip(WRITE_OUT_TRIP).call(WRITE_OUT);
  const r = run(l);
  assert.equal(r.notReplayable['not-armed'], 1);
  assert.equal(r.notReplayable['after-gap'], 1);
  assert.equal(r.matched, 1);
  assert.deepEqual(r.mismatches, []);
});

test('AC4: cwd that no longer resolves to cwdReal is cwd-changed', T, () => {
  const r = run(ledger().issued().armed('st1', '/nonexistent-replay/a', '/nonexistent-replay/b').trip(BOGUS).call(LS).trip(LS_TRIP).call(READ_IN));
  assert.equal(r.notReplayable['cwd-changed'], 1);
  assert.equal(r.notReplayable['after-gap'], 1);
  assert.deepEqual(r.mismatches, []);
});

test('AC4: cwd that still resolves to cwdReal through a symlink is replayed normally', T, () => {
  const dir = mkdtempSync(join(tmpdir(), 'replay-'));
  try {
    mkdirSync(join(dir, 'target'));
    symlinkSync(join(dir, 'target'), join(dir, 'link'));
    const r = run(ledger().issued().armed('st1', join(dir, 'link'), realpathSync(join(dir, 'target'))).trip(WRITE_OUT_TRIP).call(WRITE_OUT));
    assert.equal(r.notReplayable['cwd-changed'] ?? 0, 0);
    assert.equal(r.matched, 1);
    assert.deepEqual(r.mismatches, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const FACTS: MergeFacts = {
  track: 'S', factoryRepo: false, repoAllows: true, slices: 1, reusedSlices: 0, grants: [], changedFiles: ['src/a.ts'],
  criticalPaths: [], protectedPaths: [], tripwires: 0, securityFindings: 0,
};
const mergeEvent = (seq: number, payload: Record<string, unknown>) =>
  ({ seq, id: `ev${seq}`, ts: '2026-12-22T00:00:00.000Z', stream: STREAM, type: 'integration.merge-decision', actor: 'factory:merge-policy', payload, payloadHash: '', prevHash: '', hash: '' });
const noBlob = (hash: string): string => { throw new Error(`no blob ${hash}`); };

test('AC5: a merge decision with facts that replays to the same auto and reasons is counted and not a mismatch', T, () => {
  const d = mergeDecision(FACTS);
  const r = replayLedger([mergeEvent(1, { auto: d.auto, reasons: d.reasons, prUrl: 'u', facts: FACTS })] as never, noBlob);
  assert.equal(r.mergeDecisions, 1);
  assert.deepEqual(r.mismatches, []);
});

test('AC5: a merge decision whose recorded reasons differ from the replay is a mismatch with stream, seq and both sides', T, () => {
  const d = mergeDecision(FACTS);
  const r = replayLedger([mergeEvent(7, { auto: d.auto, reasons: ['an older reason'], prUrl: 'u', facts: FACTS })] as never, noBlob);
  assert.equal(r.mergeDecisions, 1);
  assert.equal(r.mismatches.length, 1);
  const m = r.mismatches[0] as Record<string, unknown>;
  assert.equal(m.stream, STREAM);
  assert.equal(m.seq, 7);
  assert.deepEqual(m.recorded, { auto: d.auto, reasons: ['an older reason'] });
  assert.deepEqual(m.replayed, { auto: d.auto, reasons: d.reasons });
});

test('AC5: a merge decision whose recorded auto differs from the replay is a mismatch', T, () => {
  const d = mergeDecision(FACTS);
  const r = replayLedger([mergeEvent(3, { auto: !d.auto, reasons: d.reasons, prUrl: 'u', facts: FACTS })] as never, noBlob);
  assert.equal(r.mergeDecisions, 1);
  assert.equal(r.mismatches.length, 1);
  assert.equal(r.mismatches[0]?.seq, 3);
});

test('AC5: a merge decision without facts is counted as no-facts and not compared', T, () => {
  const r = replayLedger([mergeEvent(1, { auto: true, reasons: ['whatever'], prUrl: 'u' })] as never, noBlob);
  assert.equal(r.notReplayable['no-facts'], 1);
  assert.equal(r.mergeDecisions, 0);
  assert.deepEqual(r.mismatches, []);
});

const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'replay.ts');
const cli = (args: string[], cwd?: string) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8', timeout: 15_000 });

/** Every file under a directory, with its content hash: a snapshot to compare before and after. */
function snapshot(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  const out: Record<string, string> = {};
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const p = join(e.parentPath, e.name);
    if (e.isFile()) out[p] = sha256(readFileSync(p));
  }
  return out;
}

/** A real home: ledger.db written through Ledger, blobs through BlobStore. `bad` merge decisions are mismatches. */
function makeHome(opts: { bad?: number; keepOpen?: boolean; base?: string } = {}) {
  const base = opts.base ?? mkdtempSync(join(tmpdir(), 'replay-cli-'));
  const home = join(base, '.factory');
  const ledger = new Ledger(join(home, 'ledger.db'));
  const blobs = new BlobStore(join(home, 'blobs', 'sha256'));
  const add = (type: string, payload: Record<string, unknown>) => ledger.append({ stream: STREAM, type, actor: 'factory', payload });
  add('contract.issued', { stageId: 'st1', role: 'developer', driver: 'fake', contract: contract() });
  add('tripwire.armed', { stageId: 'st1', role: 'developer', cwd: CWD, cwdReal: CWD, protectedPaths: DEFAULT_CONFIG.protectedPaths, grants: [], looseShell: false });
  add('tripwire.tripped', { stageId: 'st1', role: 'developer', ...WRITE_OUT_TRIP });
  const text = JSON.stringify(WRITE_OUT.input);
  add('agent.telemetry', { traceId: 't', spanId: 's', name: 'tool.call', attributes: {
    'stage.id': 'st1', 'tool.name': WRITE_OUT.tool, 'tool.category': WRITE_OUT.category, 'tool.input': text, 'tool.input_hash': blobs.put(text),
  } });
  const d = mergeDecision(FACTS);
  add('integration.merge-decision', { auto: d.auto, reasons: d.reasons, prUrl: 'u', facts: FACTS });
  for (const i of Array.from({ length: opts.bad ?? 0 }, (_, k) => String(k + 1).padStart(2, '0'))) {
    add('integration.merge-decision', { auto: d.auto, reasons: [`older-reason-${i}`], prUrl: 'u', facts: FACTS });
  }
  if (!opts.keepOpen) ledger.close();
  return { base, home, ledger, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

const eventCount = (home: string): number => {
  const db = new DatabaseSync(join(home, 'ledger.db'), { readOnly: true });
  try { return Number((db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n); } finally { db.close(); }
};

test('AC6: with no mismatches the CLI prints every count and exits 0', T, () => {
  const h = makeHome();
  try {
    const r = cli(['--home', h.home]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /turns/i);
    assert.match(r.stdout, /tool calls/i);
    assert.match(r.stdout, /matched/i);
    assert.match(r.stdout, /merge decisions/i);
    assert.match(r.stdout, /not replayable/i);
    assert.match(r.stdout, /mismatches/i);
  } finally { h.cleanup(); }
});

test('AC6: without --home the CLI reads .factory in the current directory', T, () => {
  const h = makeHome();
  try {
    const r = cli([], h.base);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /turns/i);
  } finally { h.cleanup(); }
});

test('AC7: with 25 mismatches the CLI exits 1, prints the count and only the first 20 in full', T, () => {
  const h = makeHome({ bad: 25 });
  try {
    const r = cli(['--home', h.home]);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /25/);
    assert.ok(r.stdout.includes('older-reason-01'));
    assert.ok(r.stdout.includes('older-reason-20'));
    assert.ok(!r.stdout.includes('older-reason-21'));
    assert.ok(!r.stdout.includes('older-reason-25'));
  } finally { h.cleanup(); }
});

test('AC8: --json prints the whole result, including all 25 mismatches, and exits 1', T, () => {
  const h = makeHome({ bad: 25 });
  try {
    const r = cli(['--home', h.home, '--json']);
    assert.equal(r.status, 1, r.stderr);
    const out = JSON.parse(r.stdout) as Record<string, unknown>;
    assert.equal((out.mismatches as unknown[]).length, 25);
    assert.equal(out.turns, 1);
    assert.equal(out.toolCalls, 1);
    assert.equal(out.matched, 1);
    assert.equal(out.mergeDecisions, 26);
  } finally { h.cleanup(); }
});

test('AC8: --json with no mismatches prints the result and exits 0', T, () => {
  const h = makeHome();
  try {
    const r = cli(['--home', h.home, '--json']);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout) as Record<string, unknown>;
    assert.deepEqual(out.mismatches, []);
    assert.equal(out.matched, 1);
  } finally { h.cleanup(); }
});

test('AC9: a home without ledger.db exits 2 and creates nothing', T, () => {
  const home = mkdtempSync(join(tmpdir(), 'replay-cli-'));
  try {
    const r = cli(['--home', home]);
    assert.equal(r.status, 2, r.stderr);
    assert.deepEqual(readdirSync(home), []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('AC9: a home that does not exist exits 2 and is not created', T, () => {
  const base = mkdtempSync(join(tmpdir(), 'replay-cli-'));
  try {
    const r = cli(['--home', join(base, 'missing')]);
    assert.equal(r.status, 2, r.stderr);
    assert.deepEqual(readdirSync(base), []);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('AC9: a ledger.db that is not a SQLite database exits 2 and leaves the home unchanged', T, () => {
  const home = mkdtempSync(join(tmpdir(), 'replay-cli-'));
  try {
    writeFileSync(join(home, 'ledger.db'), 'this is not a database, just text '.repeat(64));
    const before = snapshot(home);
    const r = cli(['--home', home]);
    assert.equal(r.status, 2, r.stderr);
    assert.deepEqual(snapshot(home), before);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('AC10: while the factory holds the lock and the ledger is open, the CLI completes and changes nothing', T, () => {
  const h = makeHome({ keepOpen: true });
  const release = acquireLock(h.home);
  try {
    const count = eventCount(h.home);
    const before = snapshot(h.home);
    const r = cli(['--home', h.home]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /tool calls/i);
    assert.equal(eventCount(h.home), count);
    assert.deepEqual(snapshot(h.home), before);
  } finally {
    release();
    h.ledger.close();
    h.cleanup();
  }
});

test('AC11: importing the script prints nothing, does not exit and exports replayLedger', T, async () => {
  const logged: unknown[] = [];
  const orig = { log: console.log, error: console.error };
  const exitBefore = process.exitCode;
  console.log = (...a: unknown[]) => { logged.push(a); };
  console.error = (...a: unknown[]) => { logged.push(a); };
  try {
    const mod = await import(new URL('../scripts/replay.ts?side-effects', import.meta.url).href);
    assert.equal(typeof mod.replayLedger, 'function');
  } finally {
    Object.assign(console, orig);
  }
  assert.deepEqual(logged, []);
  assert.equal(process.exitCode, exitBefore);
});
