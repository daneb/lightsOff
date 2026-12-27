import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SecurityFinding } from '../src/contracts/schemas.ts';
import { markAccepted } from '../src/deps/accept.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { loadWork, workStream } from '../src/agents/supervisor.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest } from '../src/drivers/types.ts';

const T = { timeout: 120_000 };
const REQUEST = `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"

Non-goals: transliteration. Constraint: no new dependencies.`;
const KNOWN_SINCE_2020 = { versions: { '4.0.0': {} }, time: { created: '2020-01-01T00:00:00.000Z', '4.0.0': '2020-01-01T00:00:00.000Z' } };
const EXPRES = 'expres: looks like the popular package express';

/** Its developer adds `expres` to package.json once the mock work is written. */
class ExpresDriver extends MockDriver {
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

/** A mock run on the demo repo with the grant `package.json` and its plan approved. */
async function refusedRun() {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-accept-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const deps = createDeps(config, { mock: new ExpresDriver() });
  deps.npmRegistry = async () => ({ status: 200, body: KNOWN_SINCE_2020 });
  const factory = new Factory(deps);
  factory.boot(); factory.startSetup();
  for (const a of ['mock', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request', grants: ['package.json'] });
  await factory.idle();
  factory.approvePlan(workId);
  await factory.idle();
  const runId = factory.projector.state.works[workId].runIds[0];
  const events = [...factory.deps.ledger.stream(runStream(runId))];
  return { factory, workId, runId, events, status: factory.projector.state.runs[runId].status };
}

const finding = (severity: SecurityFinding['severity'], message: string): SecurityFinding => ({ severity, message, remediation: 'r' });

test('AC1: markAccepted downgrades only the accepted high findings, keeps the order and leaves its input alone', T, () => {
  const findings = [finding('high', 'a'), finding('high', 'b'), finding('medium', 'a')];
  const before = structuredClone(findings);

  const result = markAccepted(findings, ['a']);

  assert.deepEqual(result, [finding('medium', 'a (accepted by a person)'), finding('high', 'b'), finding('medium', 'a')]);
  assert.deepEqual(findings, before);
  assert.notEqual(result[0], findings[0]);
});

test('AC1: markAccepted with nothing accepted returns the findings unchanged', T, () => {
  const findings = [finding('high', 'a')];

  const result = markAccepted(findings, []);

  assert.deepEqual(result, [finding('high', 'a')]);
});

test('AC2: a refused run emits one packages.refused event, followed straight by run.failed', T, async () => {
  const { status, events } = await refusedRun();

  const refused = events.filter((e) => e.type === 'packages.refused');
  const at = events.findIndex((e) => e.type === 'packages.refused');
  assert.equal(status, 'failed');
  assert.equal(refused.length, 1);
  assert.deepEqual(refused[0]?.payload, { sliceId: 'S1', findings: [EXPRES] });
  assert.equal(events[at + 1]?.type, 'run.failed');
});

test('AC6: loadWork starts acceptedPackages empty and collects the findings of every work.packages.accepted event', T, async () => {
  const { factory, workId, runId } = await refusedRun();
  const empty = loadWork(factory.deps, workId)?.acceptedPackages;

  factory.deps.ledger.append({ stream: workStream(workId), type: 'work.packages.accepted', actor: 'user', payload: { runId, findings: [EXPRES] } });
  factory.deps.ledger.append({ stream: workStream(workId), type: 'work.packages.accepted', actor: 'user', payload: { runId, findings: ['other: x'] } });
  const collected = loadWork(factory.deps, workId)?.acceptedPackages;

  assert.deepEqual(empty, []);
  assert.deepEqual(collected, [EXPRES, 'other: x']);
});
