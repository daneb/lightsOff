import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { runAgent } from '../src/agents/runtime.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { Projector } from '../src/core/projections.ts';
import type { Driver, DriverEvent } from '../src/drivers/types.ts';

const T = { timeout: 10_000 };
const HASH = 'a'.repeat(64);

/** Runs one agent that only emits `event`; gives its telemetry attributes and the blob store. */
async function record(t: TestContext, event: DriverEvent, breakBlobs = false) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-full-log-'));
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  const driver = {
    name: 'claude-code',
    probe: async () => ({ installed: true, authenticated: true, detail: '' }),
    run: async (req) => {
      req.onEvent(event);
      return { ok: true, rawText: 'done', exitCode: 0, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } };
    },
  } as Driver;
  const deps = createDeps(config, { 'claude-code': driver });
  deps.config.drivers.default = 'claude-code';
  t.after(() => { deps.ledger.close(); rmSync(base, { recursive: true, force: true }); });
  const put = deps.blobs.put.bind(deps.blobs);
  if (breakBlobs) deps.blobs.put = (content) => { if (content === long) throw new Error('disk full'); return put(content); };
  await runAgent(deps, {
    contract: contractFor('developer', { config }), stream: 'run:r1', stageId: 'st1',
    trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }, task: 't', artifacts: {} as never, cwd: join(base, 'work'), issuedFor: {},
  });
  const names = ['agent.thought', 'agent.log', 'tool.error'];
  const found = deps.ledger.stream('run:r1').find((e) => names.includes((e.payload as { name: string }).name));
  return { attrs: (found!.payload as { attributes: Record<string, any> }).attributes, blobs: deps.blobs };
}

const long = `start ${'word '.repeat(200)}end`;
const cases: [string, number, (text: string) => DriverEvent][] = [
  ['agent.thought', 400, (text) => ({ kind: 'text', text } as DriverEvent)],
  ['agent.log', 400, (text) => ({ kind: 'log', level: 'warn', text } as DriverEvent)],
  ['tool.error', 300, (text) => ({ kind: 'tool_result', tool: 'Read', isError: true, text } as DriverEvent)],
];
for (const [name, max, event] of cases) {
  test(`AC1: a long ${name} keeps its start in the ledger and is stored whole`, T, async (t) => {
    const { attrs, blobs } = await record(t, event(long));
    assert.equal(attrs.text, long.slice(0, max));
    assert.equal(blobs.get(attrs.text_hash), long);
  });

  test(`AC2: a ${name} that fits is recorded whole, without a hash`, T, async (t) => {
    const { attrs } = await record(t, event('x'.repeat(max)));
    assert.equal(attrs.text, 'x'.repeat(max));
    assert.equal('text_hash' in attrs, false);
  });
}

test('AC3: a credential in a long text reaches neither the ledger nor the stored text', T, async (t) => {
  const credential = ['gh', 'p_', 'a1B2'.repeat(8)].join('');
  const { attrs, blobs } = await record(t, { kind: 'text', text: `uses ${credential} ${long}` } as DriverEvent);
  assert.match(attrs.text, /^uses .+ start word/);
  const stored = blobs.get(attrs.text_hash);
  assert.ok(stored.endsWith(long));
  assert.ok(!`${attrs.text}${stored}`.includes('a1B2'));
});

test('AC4: when the full text cannot be stored, its start is still recorded', T, async (t) => {
  const { attrs } = await record(t, { kind: 'text', text: long } as DriverEvent, true);
  assert.equal(attrs.text, long.slice(0, 400));
  assert.equal('text_hash' in attrs, false);
});

const ev = (seq: number, type: string, payload: Record<string, unknown>) =>
  ({ seq, ts: `2026-01-01T00:00:0${seq}.000Z`, stream: 'run:r1', type, actor: 'factory', payload }) as unknown as LedgerEvent;
/** The activity the page gets for one telemetry event of a stage that works in `/f/work/r1/st1`. */
function activity(name: string, attributes: Record<string, unknown>) {
  const state = new Projector().applyAll([
    ev(1, 'run.started', { workId: 'w1', repoId: 'repo', track: 'B', traceId: 't', stages: ['developer'] }),
    ev(2, 'stage.started', { stageId: 'st1', role: 'developer' }),
    ev(3, 'tripwire.armed', { stageId: 'st1', cwd: '/f/work/r1/st1', cwdReal: '/private/f/work/r1/st1' }),
    ev(4, 'agent.telemetry', { name, attributes: { 'stage.id': 'st1', ...attributes } }),
  ]).state;
  const { text, hash } = state.runs.r1!.stages[0]!.activity[0]!;
  return { text, hash };
}

test('AC5: the activity shows all of a tool input the ledger has, with paths relative to the work folder', T, () => {
  const command = `cat /f/work/r1/st1/src/a.rs /private/f/work/r1/st1/src/b.rs /f/work/r1/st1/src/c.rs /f/other/d.rs ${'x'.repeat(200)}`;
  const shown = activity('tool.call', { 'tool.name': 'Bash', 'tool.input': JSON.stringify({ command }), 'tool.input_hash': HASH });
  assert.deepEqual(shown, { text: `Bash {"command":"cat src/a.rs src/b.rs src/c.rs /f/other/d.rs ${'x'.repeat(200)}"}`, hash: undefined });
});

test('AC6: the activity has the hash of a tool input the ledger cut off, and of a long text', T, () => {
  const input = `{"command":"${'x'.repeat(388)}`;
  assert.equal(input.length, 400);
  assert.deepEqual(activity('tool.call', { 'tool.name': 'Bash', 'tool.input': input, 'tool.input_hash': HASH }), { text: `Bash ${input}`, hash: HASH });
  assert.deepEqual(activity('agent.thought', { text: 'the start', text_hash: HASH }), { text: 'the start', hash: HASH });
  assert.deepEqual(activity('agent.thought', { text: 'short' }), { text: 'short', hash: undefined });
});
