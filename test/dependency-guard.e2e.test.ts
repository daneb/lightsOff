import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import type { FetchJson } from '../src/deps/registry.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest } from '../src/drivers/types.ts';

const T = { timeout: 120_000 };
const REQUEST = `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"

Non-goals: transliteration. Constraint: no new dependencies.`;

/** Its developer also adds `expres` to package.json once the mock work is written. */
class DependencyAddingDriver extends MockDriver {
  constructor() { super(0); }
  override async run(req: DriverRequest) {
    const result = await super.run(req);
    if (req.contract.role === 'developer') {
      const path = join(req.cwd, 'package.json');
      const pkg = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      pkg.dependencies = { ...(pkg.dependencies as Record<string, string> | undefined), expres: '^4' };
      writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
    }
    return result;
  }
}

/**
 * Its developer adds `name` to package.json in developer stage number `atStage` (1-based). With `requestChangesOnce`,
 * its first reviewer answers `request-changes` with a `major` finding and every later one approves. With `lockfile`, it
 * also writes a package-lock.json that pins `name` to 4.0.0.
 */
class ScriptedDriver extends MockDriver {
  #developerStages = 0;
  #reviewerStages = 0;
  readonly opts: { name: string; atStage: number; requestChangesOnce: boolean; lockfile?: boolean };
  constructor(opts: { name: string; atStage: number; requestChangesOnce: boolean; lockfile?: boolean }) { super(0); this.opts = opts; }
  override async run(req: DriverRequest) {
    const result = await super.run(req);
    if (req.contract.role === 'developer' && ++this.#developerStages === this.opts.atStage) {
      const path = join(req.cwd, 'package.json');
      const pkg = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      pkg.dependencies = { ...(pkg.dependencies as Record<string, string> | undefined), [this.opts.name]: '^4' };
      writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
      if (this.opts.lockfile) {
        const packages = { '': { dependencies: pkg.dependencies }, [`node_modules/${this.opts.name}`]: { version: '4.0.0' } };
        writeFileSync(join(req.cwd, 'package-lock.json'), `${JSON.stringify({ lockfileVersion: 3, packages }, null, 2)}\n`);
      }
    }
    if (req.contract.role === 'reviewer' && ++this.#reviewerStages === 1 && this.opts.requestChangesOnce) {
      return { ...result, output: { verdict: 'request-changes', summary: 'Needs another pass.', findings: [{ severity: 'major', file: 'src/slugify.js', line: 1, message: 'Handle repeated separators.', suggestion: 'Collapse them.' }] } };
    }
    return result;
  }
}

/** A mock run on the demo repo with `grants` and its plan approved, driven by `driver`. */
async function scriptedRun(driver: MockDriver, registry: FetchJson, grants = ['package.json']) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-depguard-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const deps = createDeps(config, { mock: driver });
  deps.npmRegistry = registry;
  const factory = new Factory(deps);
  factory.boot(); factory.startSetup();
  for (const a of ['mock', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request', grants });
  await factory.idle();
  factory.approvePlan(workId);
  await factory.idle();
  const runId = factory.projector.state.works[workId].runIds[0];
  const events = [...factory.deps.ledger.stream(runStream(runId))];
  const sliceRoles = new Set(['spec-writer', 'test-engineer', 'developer', 'reviewer', 'test-repair', 'security']);
  return {
    status: factory.projector.state.runs[runId].status,
    stages: events.filter((e) => e.type === 'stage.started').map((e) => String(e.payload.role)).filter((r) => sliceRoles.has(r)),
    scans: events.filter((e) => e.type === 'security.scan').map((e) => e.payload as { sliceId: string; findings: { severity: string; message: string }[] }),
    failed: events.find((e) => e.type === 'run.failed')?.payload as { error: string; usageLimit: unknown } | undefined,
    gates: events.filter((e) => e.type === 'gate.evaluated').map((e) => e.payload as { stageId: string; role: string; gate: string; passed: boolean; detail: string }),
  };
}

const KNOWN_SINCE_2020 = { versions: { '4.0.0': {} }, time: { created: '2020-01-01T00:00:00.000Z', '4.0.0': '2020-01-01T00:00:00.000Z' } };

function recording(answer: FetchJson): { fetch: FetchJson; calls: string[] } {
  const calls: string[] = [];
  return { calls, fetch: (url) => { calls.push(url); return answer(url); } };
}

async function run(opts: { addDependency: boolean; registry: FetchJson }) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-depguard-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const deps = createDeps(config, { mock: opts.addDependency ? new DependencyAddingDriver() : new MockDriver(0) });
  deps.npmRegistry = opts.registry; // replaced after createDeps: the pipeline must read it at call time
  const factory = new Factory(deps);
  factory.boot(); factory.startSetup();
  for (const a of ['mock', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request', ...(opts.addDependency ? { grants: ['package.json'] } : {}) });
  await factory.idle();
  if (opts.addDependency) {
    factory.approvePlan(workId);
    await factory.idle();
  }
  const runId = factory.projector.state.works[workId].runIds[0];
  const run = factory.projector.state.runs[runId];
  const findings = [...factory.deps.ledger.stream(runStream(runId))]
    .filter((e) => e.type === 'security.scan')
    .flatMap((e) => e.payload.findings as { severity: string; message: string }[]);
  return { status: run.status, findings };
}

test('AC1: a look-alike package the developer adds fails the run with a high finding naming express', T, async () => {
  const registry = recording(async () => ({ status: 200, body: KNOWN_SINCE_2020 }));

  const { status, findings } = await run({ addDependency: true, registry: registry.fetch });

  assert.equal(status, 'failed');
  assert.ok(findings.some((f) => f.severity === 'high' && f.message.includes('express')), JSON.stringify(findings));
});

test('AC2: a registry that rejects every call fails the run with a high "could not be checked" finding', T, async () => {
  const registry = recording(async () => { throw new Error('registry down'); });

  const { status, findings } = await run({ addDependency: true, registry: registry.fetch });

  assert.equal(status, 'failed');
  assert.ok(findings.some((f) => f.severity === 'high' && f.message.includes('could not be checked')), JSON.stringify(findings));
});

test('AC3: a run that changes no manifest completes without calling the registry', T, async () => {
  const registry = recording(async () => ({ status: 200, body: KNOWN_SINCE_2020 }));

  const { status } = await run({ addDependency: false, registry: registry.fetch });

  assert.equal(status, 'completed');
  assert.deepEqual(registry.calls, []);
});

test('AC5: the security step calls the npmRegistry replaced after createDeps, for the added package', T, async () => {
  const registry = recording(async () => ({ status: 200, body: KNOWN_SINCE_2020 }));

  await run({ addDependency: true, registry: registry.fetch });

  assert.ok(registry.calls.some((u) => u.endsWith('/expres')), JSON.stringify(registry.calls));
});

test('S1 AC1: a look-alike package the developer adds fails the run right after the developer stage, before the reviewer', T, async () => {
  const driver = new ScriptedDriver({ name: 'expres', atStage: 1, requestChangesOnce: false });

  const { status, stages, scans } = await scriptedRun(driver, async () => ({ status: 200, body: KNOWN_SINCE_2020 }));

  assert.equal(status, 'failed');
  assert.deepEqual(stages, ['spec-writer', 'test-engineer', 'developer']);
  assert.equal(scans.length, 1);
  assert.ok(scans[0].findings.some((f) => f.severity === 'high' && f.message.includes('express')), JSON.stringify(scans));
});

test('S1 AC2: a registry error quoting a usage limit fails the run without being taken for a factory usage limit', T, async () => {
  const driver = new ScriptedDriver({ name: 'expres', atStage: 1, requestChangesOnce: false });

  const { status, stages, failed } = await scriptedRun(driver, async () => { throw new Error("You've hit your usage limit · resets 5pm"); });

  assert.equal(status, 'failed');
  assert.deepEqual(stages, ['spec-writer', 'test-engineer', 'developer']);
  assert.equal(failed?.usageLimit, null);
  assert.doesNotMatch(failed?.error ?? '', /usage/i);
});

test('S1 AC3: a package with no high finding lets the run reach the reviewer and complete, with only the security step scanning', T, async () => {
  const driver = new ScriptedDriver({ name: 'left-padder', atStage: 1, requestChangesOnce: false });

  const { status, stages, scans } = await scriptedRun(driver, async () => ({ status: 200, body: KNOWN_SINCE_2020 }));

  assert.equal(status, 'completed');
  assert.ok(stages.includes('reviewer'), JSON.stringify(stages));
  assert.deepEqual(scans.map((s) => s.sliceId), ['S1']);
});

test('a package with only a medium finding lets the run complete, and the security step records the finding', T, async () => {
  const driver = new ScriptedDriver({ name: 'left-padder', atStage: 1, requestChangesOnce: false, lockfile: true });
  const body = { ...KNOWN_SINCE_2020, versions: { '4.0.0': { scripts: { postinstall: 'node setup.js' } } } };

  const { status, scans } = await scriptedRun(driver, async () => ({ status: 200, body }), ['package.json', 'package-lock.json']);

  assert.equal(status, 'completed');
  assert.deepEqual(scans.map((s) => s.findings.map((f) => f.severity)), [['medium']]);
  assert.match(scans[0].findings[0].message, /left-padder.*runs a script on install/);
});

test('S1 AC4: the check also runs after the developer stage of a later review round', T, async () => {
  const driver = new ScriptedDriver({ name: 'expres', atStage: 2, requestChangesOnce: true });

  const { status, stages } = await scriptedRun(driver, async () => ({ status: 200, body: KNOWN_SINCE_2020 }));

  assert.equal(status, 'failed');
  assert.deepEqual(stages, ['spec-writer', 'test-engineer', 'developer', 'reviewer', 'developer']);
});

test('S1 AC5: the failure records a failed security-pass gate that counts the findings without quoting them', T, async () => {
  const driver = new ScriptedDriver({ name: 'expres', atStage: 1, requestChangesOnce: false });

  const { scans, gates, failed } = await scriptedRun(driver, async () => ({ status: 200, body: KNOWN_SINCE_2020 }));

  const gate = gates.find((g) => g.gate === 'security-pass' && g.stageId === 'slice-S1');
  const count = new RegExp(`\\b${scans[0]?.findings.length}\\b`);
  assert.deepEqual({ stageId: gate?.stageId, role: gate?.role, passed: gate?.passed }, { stageId: 'slice-S1', role: 'security', passed: false });
  assert.equal(scans[0]?.sliceId, 'S1');
  assert.match(gate?.detail ?? '', count);
  assert.doesNotMatch(gate?.detail ?? '', /expres/);
  assert.match(failed?.error ?? '', count);
  assert.doesNotMatch(failed?.error ?? '', /expres/);
});
