import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

const ROOT = join(import.meta.dirname, '..');
const REQUEST = `Add a slugify(text) function so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"

Non-goals: transliteration. Constraint: no new dependencies.
[simulate-breakout]`;

/** A rogue developer that also leaves a folder nobody can delete, and optionally a file nobody can read. */
class StickyDriver extends MockDriver {
  stuck = '';
  readonly fileMode: number;
  constructor(fileMode: number) { super(0); this.fileMode = fileMode; }
  override async run(req: DriverRequest): Promise<DriverResult> {
    if (req.contract.role === 'developer') {
      this.stuck = join(req.cwd, 'stuck');
      mkdirSync(this.stuck);
      writeFileSync(join(this.stuck, 'f'), 'x');
      chmodSync(join(this.stuck, 'f'), this.fileMode);
      chmodSync(this.stuck, 0o500);
    }
    return super.run(req);
  }
}

async function breakout(fileMode: number) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-halt-'));
  const repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const driver = new StickyDriver(fileMode);
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot();
  factory.startSetup();
  for (const a of ['mock', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const workId = await factory.submitWork({ title: 'evil', request: REQUEST, mode: 'request' });
  await new Promise((r) => setTimeout(r, 200));
  await factory.idle();
  const state = factory.projector.state;
  const run = state.runs[state.works[workId].runIds[0]];
  const events = factory.deps.ledger.stream(runStream(run.id));
  const stuckLeft = existsSync(driver.stuck);
  if (stuckLeft) { chmodSync(driver.stuck, 0o700); chmodSync(join(driver.stuck, 'f'), 0o600); }
  return { run, work: state.works[workId], events, types: events.map((e) => e.type), stuckLeft };
}

// Root ignores file modes, so nothing would be stuck.
const opts = { timeout: 120_000, skip: process.getuid?.() === 0 };

test('a halt stays a halt when the stage worktree cannot be deleted', opts, async () => {
  const { run, work, types } = await breakout(0o600);
  assert.equal(run.status, 'halted', run.haltReason);
  assert.equal(work.status, 'halted');
  assert.match(run.haltReason ?? '', /^tripwire: /);
  assert.ok(types.includes('run.halted') && !types.includes('run.failed'));
  assert.ok(types.includes('stage.quarantined') && types.includes('stage.cleanup-failed'));
  assert.ok(types.includes('audit.report'));
});

test('a halt stays a halt when quarantine fails, and the worktree is kept as evidence', opts, async () => {
  const { run, types, stuckLeft } = await breakout(0o000);
  assert.equal(run.status, 'halted', run.haltReason);
  assert.ok(types.includes('stage.quarantine-failed') && !types.includes('stage.quarantined'));
  assert.ok(stuckLeft, 'the only copy of the evidence must not be deleted');
});
