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

const EXPRES_SINCE_2020 = { versions: { '4.0.0': {} }, time: { created: '2020-01-01T00:00:00.000Z', '4.0.0': '2020-01-01T00:00:00.000Z' } };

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
  const registry = recording(async () => ({ status: 200, body: EXPRES_SINCE_2020 }));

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
  const registry = recording(async () => ({ status: 200, body: EXPRES_SINCE_2020 }));

  const { status } = await run({ addDependency: false, registry: registry.fetch });

  assert.equal(status, 'completed');
  assert.deepEqual(registry.calls, []);
});

test('AC5: the security step calls the npmRegistry replaced after createDeps, for the added package', T, async () => {
  const registry = recording(async () => ({ status: 200, body: EXPRES_SINCE_2020 }));

  await run({ addDependency: true, registry: registry.fetch });

  assert.ok(registry.calls.some((u) => u.endsWith('/expres')), JSON.stringify(registry.calls));
});
