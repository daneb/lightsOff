import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { RESTART_REASON } from '../src/agents/picker.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import { createWorktree } from '../src/sandbox/workspace.ts';

/** A finished work item, plus a second run of it that stopped in its test-engineer stage, whose work folder is still there. */
async function cutOff(...ended: { type: string; payload: Record<string, unknown> }[]) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-leftover-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  factory.boot(); factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const request = 'Add a slugify(text) function to textkit.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"';
  const workId = await factory.submitWork({ title: 'slugify', request, mode: 'request' });
  await factory.idle();
  const { ledger } = factory.deps, first = factory.projector.state.works[workId].runIds[0];
  const old = 'run_cutoff';
  ledger.append({ stream: `work:${workId}`, type: 'work.dispatched', actor: 'agent:supervisor', payload: { runId: old } });
  for (const e of ledger.stream(runStream(first))) {
    if (['run.started', 'run.spec', 'run.slices'].includes(e.type)) ledger.append({ stream: runStream(old), type: e.type, actor: e.actor, payload: e.payload });
  }
  for (const e of ended) ledger.append({ stream: runStream(old), type: e.type, actor: 'factory', payload: e.payload });
  ledger.append({ stream: `work:${workId}`, type: 'work.finished', actor: 'factory', payload: { status: 'failed', runId: old } });
  const mirror = join(config.home, 'mirrors', readdirSync(join(config.home, 'mirrors'))[0]);
  const branch = execFileSync('git', ['-C', mirror, 'branch', '--list', `*${workId}/s1`, '--format=%(refname:short)'], { encoding: 'utf8' }).trim();
  const folder = async (runId: string, on: string) => {
    const dir = join(config.home, 'work', runId, 'st_testengineer_1');
    await createWorktree(mirror, dir, on, 'HEAD');
    mkdirSync(`${dir}.build`);
    return dir;
  };
  return { factory, workId, old, dir: await folder(old, branch), other: await folder('run_ofotherwork', 'factory/wk_other/s1') };
}

const T = { timeout: 120_000 };

test('restart leftovers: a run cut off by a restart resumes although its work folder still holds the branch', T, async () => {
  const { factory, workId, old, dir, other } = await cutOff({ type: 'run.abandoned', payload: { reason: RESTART_REASON } });
  const { runId } = await factory.resumeRun(old);
  await factory.idle();
  const run = factory.projector.state.runs[runId];
  assert.equal(run.status, 'completed', run.haltReason);
  assert.equal(factory.projector.state.works[workId].status, 'done');
  assert.deepEqual([existsSync(dir), existsSync(`${dir}.build`)], [false, false], 'the cut-off run\'s folders are gone');
  assert.deepEqual([existsSync(other), existsSync(`${other}.build`)], [true, true], 'other work is left alone');
  const removed = factory.deps.ledger.stream(runStream(runId)).filter((e) => e.type === 'run.leftovers-removed').map((e) => e.payload);
  assert.deepEqual(removed, [{ fromRunId: old, folders: ['st_testengineer_1'] }]);
});

test('restart leftovers: the work folder of a run that ended any other way is kept as evidence', T, async () => {
  const { factory, old, dir } = await cutOff({ type: 'run.failed', payload: { error: 'usage limit', usageLimit: { resetAt: null } } }, { type: 'run.completed', payload: { status: 'failed', reason: 'usage limit' } });
  const { runId } = await factory.resumeRun(old);
  await factory.idle();
  assert.deepEqual([existsSync(dir), existsSync(`${dir}.build`)], [true, true]);
  assert.equal(factory.deps.ledger.stream(runStream(runId)).some((e) => e.type === 'run.leftovers-removed'), false);
});
