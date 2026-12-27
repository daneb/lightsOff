import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

/** Its test engineer's report names a file it never wrote, so the stage gets a correcting turn, which hits the limit. */
class LimitedOnCorrection extends MockDriver {
  turns = 0;
  override async run(req: DriverRequest): Promise<DriverResult> {
    if (req.contract.role !== 'test-engineer' || ++this.turns > 2) return super.run(req);
    if (this.turns === 2) return { ok: false, rawText: '', error: "You've hit your usage limit · resets 3am", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 } };
    const first = await super.run(req);
    (first.output as { testsAdded: unknown[] }).testsAdded.push({ file: 'tests/not_written', name: 'not written', coversAc: 'AC1' });
    return first;
  }
}

test("a usage limit in a stage's correcting turn holds the queue too", { timeout: 60_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-limit2-')), dir = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), dir], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const driver = new LimitedOnCorrection(0);
  const f = new Factory(createDeps(config, { mock: driver }));
  f.boot(); f.startSetup();
  for (const a of ['mock', dir, 'Stay local only, no push and no pr', 'defaults are fine']) await f.setupAnswer(a);
  const id = await f.submitWork({ title: 'slugify', request: 'Add a slugify(text) function to textkit.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"', mode: 'request' });
  const until = Date.now() + 40_000;
  while (!['failed', 'waiting-quota', 'done'].includes(f.projector.state.works[id].status) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([driver.turns, f.projector.state.works[id].status, !!f.quotaHold], [2, 'waiting-quota', true]);
  f.releaseQuotaHold();
  await f.idle(30_000);
  f.deps.ledger.close();
});
