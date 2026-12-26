import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { workStream } from '../src/agents/supervisor.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest } from '../src/drivers/types.ts';

const T = { timeout: 120_000 };
const REQUEST = `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"
- Given a non-string when slugify is called then it throws a TypeError

Non-goals: transliteration. Constraint: no new dependencies.`;

/** Its developer also writes `extra`, straight to disk: no tool call names it, so only the check of the diff sees it. */
class ExtraFileDriver extends MockDriver {
  readonly extra?: string;
  constructor(extra?: string) { super(0); this.extra = extra; }
  override async run(req: DriverRequest) {
    if (this.extra && req.contract.role === 'developer') {
      mkdirSync(join(req.cwd, this.extra, '..'), { recursive: true });
      writeFileSync(join(req.cwd, this.extra), 'x\n');
    }
    return super.run(req);
  }
}

async function work(extra?: string, grants: string[] = [], tweak: (f: Factory) => void = () => {}) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-shadow-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory'), protectedPaths: ['guarded/**'] });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: new ExtraFileDriver(extra) }));
  factory.boot(); factory.startSetup();
  for (const a of ['mock', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  tweak(factory);
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request', grants });
  await factory.idle();
  const state = factory.projector.state, runId = state.works[workId].runIds[0];
  const { ledger, policies } = factory.deps;
  return { workId, hash: policies.hash, status: runId && state.runs[runId].status, work: [...ledger.stream(workStream(workId))], run: runId ? [...ledger.stream(runStream(runId))] : [] };
}

const of = (events: LedgerEvent[], type: string) => events.filter((e) => e.type === type);

test('a run judges every changed file of every stage by the policies, and they agree with today\'s checks', T, async () => {
  const { run, status, hash } = await work();
  assert.equal(status, 'completed');
  const decided = of(run, 'policy.decided');
  const perStage = (id: unknown) => decided.filter((e) => e.payload.stageId === id).length;
  const stages = of(run, 'stage.completed').map((e) => [e.payload.role, (e.payload.diff as { files: number }).files, perStage(e.payload.stageId)]);
  assert.deepEqual(stages.filter(([, files, judged]) => files !== judged), []);
  assert.ok(stages.some(([role, files]) => role === 'developer' && Number(files) > 0));
  assert.deepEqual([...new Set(decided.map((e) => JSON.stringify([e.actor, e.payload.check, e.payload.decision, e.payload.policyHash])))],
    [JSON.stringify(['factory:policy', 'change', 'allow', hash])]);
  assert.deepEqual(of(run, 'policy.mismatch'), []);
});

// [file the developer leaves behind, does the run halt on it, the policies that deny it]
const DENIED: [string, string, string[]][] = [
  ['guarded/rules.txt', 'halted', ['base.changed-protected', 'base.changed-outside-scope']],
  ['notes/outside.txt', 'failed', ['base.changed-outside-scope']],
];
for (const [file, status, ids] of DENIED) {
  test(`a stage that changed ${file} records the policies' deny before the run is ${status}`, T, async () => {
    const r = await work(file);
    assert.equal(r.status, status);
    const denied = of(r.run, 'policy.decided').filter((e) => e.payload.decision === 'deny');
    assert.deepEqual(denied.map((e) => [e.payload.role, e.payload.resource, e.payload.policies]), [['developer', `File::${JSON.stringify(file)}`, ids]]);
    const failed = of(r.run, 'stage.failed')[0];
    assert.ok(denied[0].seq < failed.seq);
    assert.deepEqual(of(r.run, 'policy.mismatch'), []);
  });
}

test('policies that disagree are reported for the file and for its gate, and change nothing about the run', T, async () => {
  const id = 'base.changed-outside-scope';
  const r = await work('notes/outside.txt', [], (f) => { f.deps.policies = { ...f.deps.policies, policies: f.deps.policies.policies.filter((p) => p.id !== id) }; });
  assert.equal(r.status, 'failed');
  assert.match(String(of(r.run, 'stage.failed')[0].payload.error), /files outside write scope: notes\/outside\.txt/);
  assert.deepEqual(of(r.run, 'policy.mismatch').map((e) => [e.actor, e.payload.check, e.payload.role, e.payload.resource ?? e.payload.gate]),
    [['factory:policy', 'change', 'developer', 'File::"notes/outside.txt"'], ['factory:policy', 'gate', 'developer', 'scope']]);
});

test('a cancelled run records no policy decision after run.cancelled', T, async () => {
  const r = await work('notes/outside.txt', [], (f) => {
    const append = f.deps.ledger.append.bind(f.deps.ledger);
    let done = false;
    f.deps.ledger.append = (e) => { // cancel in the middle of the developer's checks: one of its two files is judged, the other is not
      const out = append(e);
      if (!done && e.type === 'policy.decided' && e.payload.role === 'developer') { done = true; f.cancelRun(e.stream.slice(4)); }
      return out;
    };
  });
  const types = r.run.map((e) => e.type);
  assert.equal(types.slice(types.indexOf('run.cancelled')).filter((t) => t.startsWith('policy.')).length, 0);
  assert.equal(of(r.run, 'policy.decided').filter((e) => e.payload.role === 'developer').length, 1);
});

// [grants, decision, what the Supervisor tells the user]
const PLANS: [string[], string, RegExp][] = [
  [[], 'allow', /Dispatching now\.$/],
  [['docs/**'], 'deny', /\*\*Your approval is required\*\* before I dispatch \(this work has path grants\)\.$/],
];
for (const [grants, decision, says] of PLANS) {
  test(`a plan with ${grants.length} grant(s) records one start decision (${decision}) that agrees with the Supervisor`, T, async () => {
    const r = await work(undefined, grants);
    const decided = of(r.work, 'policy.decided');
    assert.deepEqual(decided.map((e) => [e.actor, e.payload.check, e.payload.decision, e.payload.policyHash]), [['factory:policy', 'start', decision, r.hash]]);
    assert.ok(decided[0].seq < of(r.work, 'work.plan.proposed')[0].seq);
    assert.ok(of(r.work, 'work.message').some((e) => says.test(String(e.payload.text))));
    assert.deepEqual(of(r.work, 'policy.mismatch'), []);
  });
}
