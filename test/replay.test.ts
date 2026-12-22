import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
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
