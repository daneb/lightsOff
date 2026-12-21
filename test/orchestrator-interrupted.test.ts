import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { Driver, DriverRequest } from '../src/drivers/types.ts';
import { runStream } from '../src/agents/pipeline.ts';

const T = { timeout: 60_000 };
const REQUEST = `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.`;
const LIMIT_MSG = "You've hit your 5-hour limit · resets 3am (Africa/Johannesburg)";
const failing = (error: string) => ({ ok: false, rawText: '', error, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 } });

/** A mock driver whose first developer call fails with `error`. */
function driverFailingOnce(error: string): Driver {
  const mock = new MockDriver(0);
  let calls = 0;
  return {
    name: 'mock',
    probe: () => mock.probe(),
    run: async (req: DriverRequest) => (req.contract.role === 'developer' && calls++ === 0 ? failing(error) : mock.run(req)),
  };
}

async function harness(driver: Driver) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-interrupted-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot(); factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  return factory;
}

async function waitFor<V>(probe: () => V | undefined, what: string, ms = 30_000): Promise<V> {
  const until = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const types = (f: Factory, runId: string) => f.deps.ledger.stream(runStream(runId)).map((e) => e.type);

test('AC4: a run interrupted by a driver usage limit records no self-assessment, and the queue is still held', T, async () => {
  const f = await harness(driverFailingOnce(LIMIT_MSG));
  const workId = await f.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await waitFor(() => f.quotaHold || undefined, 'the quota hold');
  const runId = f.projector.state.works[workId]!.runIds[0]!;
  const t = types(f, runId);
  assert.ok(t.includes('run.completed'), t.join(','));
  assert.deepEqual(t.filter((x) => x === 'run.assessed' || x === 'run.assessment.failed'), []);
  assert.equal(f.projector.state.runs[runId]!.assessment, undefined);
  assert.equal(f.projector.state.works[workId]!.status, 'waiting-quota');
});

test('AC4/AC8: a run that fails for another reason is still self-assessed with status failed', T, async () => {
  const f = await harness(driverFailingOnce('the developer crashed: segmentation fault'));
  const workId = await f.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await f.idle(30_000);
  const runId = f.projector.state.works[workId]!.runIds[0]!;
  const run = await waitFor(() => f.projector.state.runs[runId]?.assessment ? f.projector.state.runs[runId] : undefined, 'the assessment', 5_000);
  assert.equal(f.quotaHold ? 'held' : 'not held', 'not held');
  assert.deepEqual([run.status, run.assessment!.status], ['failed', 'failed']);
});
