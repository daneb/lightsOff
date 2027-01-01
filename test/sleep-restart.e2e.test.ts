import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { countTripwires, runStream } from '../src/agents/pipeline.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

const MIN = 60_000;

/** A developer that runs out of time in its first `timeouts` turns. */
class Sleeper extends MockDriver {
  turns = 0;
  readonly timeouts: number;
  constructor(timeouts: number) { super(0); this.timeouts = timeouts; }
  override async run(req: DriverRequest): Promise<DriverResult> {
    if (req.contract.role === 'developer' && ++this.turns <= this.timeouts) {
      return { ok: false, rawText: '', error: 'timeout', timedOut: true, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } };
    }
    return super.run(req);
  }
}

async function run(timeouts: number, sleptMs: number) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-sleep-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const driver = new Sleeper(timeouts);
  const deps = createDeps(config, { mock: driver });
  let settled = 0;
  deps.sleep = { sleptSince: () => sleptMs, settled: async () => { settled++; } };
  const factory = new Factory(deps);
  factory.boot(); factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const request = 'Add a slugify(text) function to textkit.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"';
  const workId = await factory.submitWork({ title: 'slugify', request, mode: 'request' });
  await factory.idle();
  const runId = factory.projector.state.works[workId].runIds[0];
  const events = factory.deps.ledger.stream(runStream(runId)) as unknown as { type: string; payload: Record<string, unknown> }[];
  return { status: factory.projector.state.runs[runId].status, turns: driver.turns, settled, events, restarts: events.filter((e) => e.type === 'stage.restarted').map((e) => e.payload) };
}

const T = { timeout: 120_000 };

test('sleep restart: a stage that timed out while the machine slept runs again after it settles', T, async () => {
  const r = await run(1, 15 * MIN);
  assert.equal(r.status, 'completed');
  assert.deepEqual([r.turns, r.settled], [2, 1]);
  assert.deepEqual(r.restarts.map((p) => [p.role, p.reason, p.sleptMs]), [['developer', 'sleep', 15 * MIN]]);
  assert.equal(r.events.filter((e) => e.type === 'tripwire.tripped').length, 1, 'the time limit is still recorded');
  assert.equal(countTripwires(r.events), 0, 'but does not hold up the merge');
});

test('sleep restart: a timeout without sleep, or with under a minute of it, still fails the run', T, async () => {
  const r = await run(1, MIN - 1);
  assert.equal(r.status, 'failed');
  assert.deepEqual([r.turns, r.settled, r.restarts.length], [1, 0, 0]);
  assert.equal(countTripwires(r.events), 1);
});

test('sleep restart: a stage starts again at most three times', T, async () => {
  const r = await run(9, 15 * MIN);
  assert.equal(r.status, 'failed');
  assert.deepEqual([r.turns, r.settled, r.restarts.length], [4, 3, 3]);
});

test('sleep restart: other tripwires of a restarted stage still count', () => {
  const trip = (stageId: string, id: string) => ({ type: 'tripwire.tripped', payload: { stageId, id } });
  const events = [trip('a', 'budget-exceeded'), trip('a', 'tool-violation'), { type: 'stage.restarted', payload: { stageId: 'a' } }, trip('b', 'budget-exceeded')];
  assert.equal(countTripwires(events), 2);
});
