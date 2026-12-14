import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest } from '../src/drivers/types.ts';
import { runStream } from '../src/agents/pipeline.ts';

const ROOT = join(import.meta.dirname, '..');
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a background process an agent leaves in its worktree is killed when the stage ends, and recorded', { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-reap-'));
  const repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const mock = new MockDriver(0);
  let leaked = 0;
  // Like Claude Code's background shell: detached from the agent's process group, still running in the worktree.
  const driver = Object.assign(Object.create(mock), {
    run: async (req: DriverRequest) => {
      if (req.contract.role === 'test-engineer' && !leaked) {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: req.cwd, detached: true, stdio: 'ignore' });
        child.unref();
        leaked = child.pid!;
      }
      return mock.run(req);
    },
  });
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot();
  try {
    factory.startSetup();
    await factory.setupAnswer('Use the mock driver please, I am already logged in');
    await factory.setupAnswer(repo);
    await factory.setupAnswer('Stay local only, no push and no pr');
    await factory.setupAnswer('defaults are fine');
    assert.equal(factory.projector.state.setup.status, 'verified');
    const workId = await factory.submitWork({ title: 'slugify', request: `Add a slugify(text) function to textkit.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration.`, mode: 'request' });
    await new Promise((r) => setTimeout(r, 200));
    await factory.idle();
    assert.ok(leaked, 'the test engineer leaked a process');
    assert.equal(alive(leaked), false, 'killed with its stage');
    const runId = factory.projector.state.works[workId].runIds[0];
    const reaped = factory.deps.ledger.stream(runStream(runId)).filter((e) => e.type === 'stage.reaped');
    assert.equal(reaped.length, 1);
    assert.deepEqual((reaped[0].payload as { role: string; pids: number[] }).role, 'test-engineer');
    assert.deepEqual((reaped[0].payload as { pids: number[] }).pids, [leaked]);
  } finally {
    if (leaked) try { process.kill(leaked, 'SIGKILL'); } catch { /* gone */ }
  }
});
