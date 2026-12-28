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
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';
import { setUp, drive, type TaskRepo } from '../src/benchmark/drive.ts';

const T = { timeout: 120_000 };
const SLUGIFY = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nOut of scope: transliteration.';
const QUOTA = "You've hit your 5-hour limit · resets 11:59pm (UTC)";
const PERSON = ['needs-info', 'spec-review', 'awaiting-approval', 'split-proposed', 'blocked', 'rejected'];
const failure = (error: string): DriverResult => ({ ok: false, rawText: '', error, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 } });

class LazyDeveloper extends MockDriver {
  override async run(req: DriverRequest): Promise<DriverResult> {
    if (req.contract.role !== 'developer') return super.run(req);
    const output = { summary: 'No change.', filesChanged: [], concerns: [], followUps: [] };
    return { ok: true, output, rawText: JSON.stringify(output), usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } };
  }
}
class QuotaSpecWriter extends MockDriver {
  override async run(req: DriverRequest): Promise<DriverResult> {
    return req.contract.role === 'spec-writer' ? failure(QUOTA) : super.run(req);
  }
}
/**
 * Never answers, and takes half a second to stop, like a real agent, so that a caller that doesn't wait for it is noticed.
 * It is the run's first agent: on a slow Mac, the time limit ran out before the developer had even started.
 */
class SilentSpecWriter extends MockDriver {
  readonly #stopped: () => void;
  constructor(stopped: () => void) { super(0); this.#stopped = stopped; }
  override async run(req: DriverRequest): Promise<DriverResult> {
    if (req.contract.role !== 'spec-writer') return super.run(req);
    return new Promise((resolve) => req.signal.addEventListener('abort', () => setTimeout(() => { this.#stopped(); resolve(failure('aborted')); }, 500), { once: true }));
  }
}

function booted(driver: MockDriver = new MockDriver(0), testCommand = 'npm test') {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-bench-'));
  const location = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), location], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot();
  const repo: TaskRepo = { name: 'textkit', location, testCommand };
  return { factory, repo };
}
async function ready(driver?: MockDriver) {
  const { factory, repo } = booted(driver);
  await setUp(factory, repo, 'mock');
  return { factory, repo, task: { title: 'slugify', request: SLUGIFY, repoId: repo.name } };
}

test('AC1: setUp writes a verified single-repo manifest for the chosen driver', T, async () => {
  const { factory, repo } = booted();
  await setUp(factory, repo, 'mock');
  const m = factory.manifest();
  assert.equal(factory.projector.state.setup.status, 'verified');
  assert.deepEqual(m?.repos.map((r) => [r.id, r.location, r.testCommand]), [[repo.name, repo.location, repo.testCommand]]);
  assert.deepEqual([m?.driver.name, m?.driver.ssoConfirmed, m?.permissions.push, m?.permissions.openPr], ['mock', true, false, 'none']);
  assert.deepEqual(m?.constraints, { maxChangedLines: factory.deps.config.budgets.maxChangedLines, maxFiles: factory.deps.config.budgets.maxFiles });
});

test('AC2: setUp rejects naming the repo when its tests cannot pass', T, async () => {
  const { factory, repo } = booted(new MockDriver(0), 'exit 1');
  await assert.rejects(setUp(factory, repo, 'mock'), (e: Error) => e instanceof Error && e.message.includes(repo.name));
});

test('AC3: a clear slugify request on the mock driver completes', T, async () => {
  const { factory, task } = await ready(new MockDriver(0));
  const ended = await drive(factory, task, 100_000);
  const work = factory.projector.state.works[ended.workId];
  assert.deepEqual([ended.end, ended.detail], ['completed', '']);
  assert.ok(work, 'workId names the submitted work item');
  assert.equal(ended.runId, work.runIds.at(-1));
  assert.notEqual(ended.runId, null);
  assert.ok(typeof ended.minutes === 'number' && ended.minutes >= 0 && ended.minutes < 2);
});

test('AC4/AC10: a vague request needs a person, ranked before idle-failed', T, async () => {
  const { factory, repo } = await ready();
  const ended = await drive(factory, { title: 'better', request: 'Make it better', repoId: repo.name }, 60_000);
  const work = factory.projector.state.works[ended.workId];
  assert.deepEqual([ended.end, ended.runId], ['needed-a-person', null]);
  assert.ok(PERSON.includes(work.status), work.status);
  assert.equal(ended.detail, `${work.status}: ${work.messages.at(-1)?.text}`);
});

test('AC5/AC8: a developer that changes nothing fails with the run haltReason', T, async () => {
  const { factory, task } = await ready(new LazyDeveloper(0));
  const ended = await drive(factory, task, 100_000);
  assert.equal(ended.end, 'failed');
  assert.match(ended.detail, /developer stage failed/);
  assert.equal(ended.detail, factory.projector.state.runs[ended.runId!].haltReason);
});

test('AC6/AC10: a quota limit is interrupted, not failed', T, async () => {
  const { factory, task } = await ready(new QuotaSpecWriter(0));
  const ended = await drive(factory, task, 60_000);
  assert.equal(factory.projector.state.works[ended.workId].status, 'waiting-quota');
  assert.equal(ended.end, 'interrupted');
  assert.equal(ended.detail, `the driver could not go on: ${factory.projector.state.runs[ended.runId!].haltReason}`);
  assert.ok(ended.detail.includes('5-hour limit'), ended.detail);
});

test('AC7: a pending PR approval needs a person; the run is cancelled and the factory idle', T, async () => {
  const { factory, task } = await ready();
  const m = factory.manifest()!;
  factory.manifest = () => ({ ...m, permissions: { ...m.permissions, push: true } });
  const ended = await drive(factory, task, 100_000);
  assert.deepEqual([ended.end, ended.detail], ['needed-a-person', 'approval of the pr']);
  assert.equal(factory.projector.state.runs[ended.runId!].status, 'cancelled');
  await factory.idle(1_000);
});

test('AC9: an agent that never answers times out, and the run is cancelled', T, async () => {
  let stopped = false;
  const { factory, task } = await ready(new SilentSpecWriter(() => { stopped = true; }));
  const started = Date.now();
  const ended = await drive(factory, task, 3_000);
  assert.deepEqual([ended.end, ended.detail], ['failed', 'it took too long']);
  assert.ok(Date.now() - started >= 3_000);
  assert.equal(factory.projector.state.runs[ended.runId!].status, 'cancelled');
  assert.ok(stopped, 'the agent had stopped before drive returned');
});
