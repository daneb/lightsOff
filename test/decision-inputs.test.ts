import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { Projector } from '../src/core/projections.ts';
import { createDeps, type FactoryDeps } from '../src/agents/deps.ts';
import { runAgent, type AgentInvocation } from '../src/agents/runtime.ts';
import { contractFor } from '../src/contracts/roles.ts';
import type { Driver, DriverEvent } from '../src/drivers/types.ts';

const T = { timeout: 10_000 };
const STREAM = 'run:r1';

/** A driver that starts no process: it emits the given events and reports the canary it was handed. */
function fakeDriver(events: DriverEvent[], seen: { canary?: string }, looseShell?: boolean): Driver {
  return {
    name: 'claude-code',
    ...(looseShell === undefined ? {} : { looseShell }),
    probe: async () => ({ installed: true, authenticated: true, detail: '' }),
    run: async (req) => {
      seen.canary = req.env.FACTORY_STAGE_CANARY;
      for (const ev of events) req.onEvent(ev);
      return { ok: true, rawText: 'done', exitCode: 0, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } };
    },
  } as Driver;
}

function setup(t: TestContext, events: DriverEvent[], looseShell?: boolean) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-decision-'));
  const cwd = join(base, 'work');
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  const seen: { canary?: string } = {};
  const deps = createDeps(config, { 'claude-code': fakeDriver(events, seen, looseShell) });
  deps.config.drivers.default = 'claude-code';
  t.after(() => { deps.ledger.close(); rmSync(base, { recursive: true, force: true }); });
  const inv: AgentInvocation = {
    contract: contractFor('developer', { config }), stream: STREAM, stageId: 'st1',
    trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }, task: 't', artifacts: {} as never, cwd, issuedFor: {},
  };
  return { deps, inv, cwd, seen };
}

const toolCalls = (deps: FactoryDeps) => deps.ledger.stream(STREAM)
  .filter((e) => e.type === 'agent.telemetry' && (e.payload as { name: string }).name === 'tool.call');
const attrs = (e: LedgerEvent) => (e.payload as { attributes: Record<string, unknown> }).attributes;
const armed = (deps: FactoryDeps) => deps.ledger.stream(STREAM).filter((e) => e.type === 'tripwire.armed');

const longInput = { file_path: `src/${'a'.repeat(500)}.ts` };
const read = (input: unknown): DriverEvent => ({ kind: 'tool_use', tool: 'Read', category: 'read', input } as DriverEvent);

test('AC1: tool.call records tool.input_hash, the blob of the full serialised input', T, async (t) => {
  const { deps, inv } = setup(t, [read(longInput)]);
  await runAgent(deps, inv);
  const a = attrs(toolCalls(deps)[0]!);
  assert.equal(a['tool.input_hash'], deps.blobs.put(JSON.stringify(longInput)));
  assert.equal(deps.blobs.get(a['tool.input_hash'] as string), JSON.stringify(longInput));
});

test('AC1: tool.input stays the first 400 characters and the existing attributes remain', T, async (t) => {
  const { deps, inv } = setup(t, [read(longInput)]);
  await runAgent(deps, inv);
  const a = attrs(toolCalls(deps)[0]!);
  assert.equal(a['tool.input'], JSON.stringify(longInput).slice(0, 400));
  assert.deepEqual(
    { role: a['agent.role'], driver: a['agent.driver'], stage: a['stage.id'], name: a['tool.name'], category: a['tool.category'] },
    { role: 'developer', driver: 'claude-code', stage: 'st1', name: 'Read', category: 'read' },
  );
});

test('AC2: a short input is recorded whole and its blob holds the same string', T, async (t) => {
  const { deps, inv } = setup(t, [read({ file_path: 'src/a.ts' })]);
  await runAgent(deps, inv);
  const a = attrs(toolCalls(deps)[0]!);
  assert.equal(a['tool.input'], '{"file_path":"src/a.ts"}');
  assert.equal(deps.blobs.get(a['tool.input_hash'] as string), '{"file_path":"src/a.ts"}');
});

test('AC2: an undefined input is stored as null', T, async (t) => {
  const { deps, inv } = setup(t, [read(undefined)]);
  await runAgent(deps, inv);
  const a = attrs(toolCalls(deps)[0]!);
  assert.equal(a['tool.input_hash'], deps.blobs.put('null'));
  assert.equal(deps.blobs.get(a['tool.input_hash'] as string), 'null');
});

test('a secret in a tool input reaches neither the blob store nor the ledger, and the event says so', T, async (t) => {
  const secret = ['gh', 'p_', 'a1B2'.repeat(8)].join('');
  const { deps, inv } = setup(t, [read({ file_path: 'src/a.ts', content: `token ${secret}` }), read({ file_path: 'src/b.ts' })]);
  await runAgent(deps, inv);
  const [withSecret, clean] = toolCalls(deps).map(attrs);
  assert.equal(withSecret!['tool.input_redacted'], 1);
  assert.equal(deps.blobs.get(withSecret!['tool.input_hash'] as string), '{"file_path":"src/a.ts","content":"token [REDACTED-SECRET]"}');
  assert.ok(!JSON.stringify([...deps.ledger.stream(STREAM)]).includes(secret));
  assert.equal('tool.input_redacted' in clean!, false);
});

test('AC3: when the blob write throws, tool.call is recorded without tool.input_hash and the stage finishes', T, async (t) => {
  const { deps, inv } = setup(t, [read({ file_path: 'src/a.ts' })]);
  const put = deps.blobs.put.bind(deps.blobs);
  deps.blobs.put = (content) => { if (content === '{"file_path":"src/a.ts"}') throw new Error('disk full'); return put(content); };
  await runAgent(deps, inv);
  const a = attrs(toolCalls(deps)[0]!);
  assert.equal(a['tool.input'], '{"file_path":"src/a.ts"}');
  assert.equal('tool.input_hash' in a, false);
  assert.ok(deps.ledger.stream(STREAM).some((e) => e.type === 'agent.output'));
  assert.ok(armed(deps).length === 1, 'the change is in place: tripwire.armed recorded');
});

test('AC4: one tripwire.armed event by factory comes before the first tool.call', T, async (t) => {
  const { deps, inv } = setup(t, [read({ file_path: 'src/a.ts' })]);
  await runAgent(deps, inv);
  const a = armed(deps);
  assert.equal(a.length, 1);
  assert.equal(a[0]!.actor, 'factory');
  assert.ok(a[0]!.seq < toolCalls(deps)[0]!.seq);
});

test('AC4: tripwire.armed payload holds the monitor inputs, with defaults for grants and looseShell', T, async (t) => {
  const { deps, inv, cwd } = setup(t, []);
  await runAgent(deps, inv);
  assert.deepEqual(armed(deps)[0]!.payload, {
    stageId: 'st1', role: 'developer', cwd, cwdReal: realpathSync(cwd),
    protectedPaths: deps.config.protectedPaths, grants: [], looseShell: false, track: '', testGlobs: [], criticalPaths: [],
  });
});

test('AC4: tripwire.armed payload carries the invocation protectedPaths, grants and the driver looseShell', T, async (t) => {
  const { deps, inv, cwd } = setup(t, [], true);
  await runAgent(deps, { ...inv, protectedPaths: ['infra/**'], grants: ['infra/a.tf'], track: 'M', testGlobs: ['test/**'] });
  assert.deepEqual(armed(deps)[0]!.payload, {
    stageId: 'st1', role: 'developer', cwd, cwdReal: realpathSync(cwd),
    protectedPaths: ['infra/**'], grants: ['infra/a.tf'], looseShell: true, track: 'M', testGlobs: ['test/**'], criticalPaths: [],
  });
});

test('AC5: the canary appears in neither tripwire.armed nor the extended tool.call', T, async (t) => {
  const { deps, inv, seen } = setup(t, [read(longInput)]);
  await runAgent(deps, inv);
  assert.ok(seen.canary && seen.canary.length > 10);
  assert.equal(armed(deps).length, 1);
  assert.ok(!JSON.stringify(armed(deps)[0]!.payload).includes(seen.canary));
  assert.ok(!JSON.stringify(attrs(toolCalls(deps)[0]!)).includes(seen.canary));
});

test('AC6: integration.merge-decision is recorded with the facts passed to mergeDecision', T, () => {
  // maybeAutoMerge is private and needs a GitHub PR, so the emitted payload is checked in the source.
  const src = readFileSync(join(import.meta.dirname, '../src/agents/pipeline.ts'), 'utf8');
  const emitted = /emit\(ctx, 'integration\.merge-decision', \{([^}]*)\}, 'factory:merge-policy'\)/.exec(src);
  assert.ok(emitted, 'merge-decision is emitted by factory:merge-policy');
  assert.match(emitted[1]!, /\bauto\b[\s\S]*\breasons\b[\s\S]*\bprUrl\b/);
  assert.match(emitted[1]!, /\bfacts\b/);
});

const ev = (seq: number, type: string, payload: Record<string, unknown>) =>
  ({ seq, ts: `2026-01-01T00:00:0${seq}.000Z`, stream: STREAM, type, actor: 'factory', payload }) as unknown as LedgerEvent;
const oldLedger = [
  ev(1, 'run.started', { workId: 'w1', repoId: 'repo', track: 'B', traceId: 't', stages: ['developer'] }),
  ev(2, 'stage.started', { stageId: 'st1', role: 'developer' }),
  ev(3, 'agent.telemetry', { name: 'tool.call', attributes: { 'agent.role': 'developer', 'stage.id': 'st1', 'tool.name': 'Read', 'tool.input': '{"file_path":"src/a.ts"}' } }),
  ev(4, 'integration.merge-decision', { auto: false, reasons: ['touches protected path'], prUrl: 'https://github.com/o/r/pull/7' }),
];

test('AC7: a ledger written before the change projects tool counts, activity and merge as before', T, () => {
  const r = new Projector().applyAll(oldLedger).state.runs.r1!;
  assert.equal(r.stages[0]!.tools, 1);
  assert.equal(r.stages[0]!.activity[0]!.text, 'Read {"file_path":"src/a.ts"}');
  assert.deepEqual(r.merge, { auto: false, reasons: ['touches protected path'], status: 'decided', prUrl: 'https://github.com/o/r/pull/7' });
});
