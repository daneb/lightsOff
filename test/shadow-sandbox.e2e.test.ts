import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverAccess, DriverRequest } from '../src/drivers/types.ts';
import { sandboxState } from '../src/sandbox/sandbox.ts';

const state = await sandboxState(DEFAULT_CONFIG);
const T = { skip: state.ok && state.kind === 'inherited' && 'already inside a factory sandbox', timeout: 120_000 };
const REQUEST = `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"

Non-goals: transliteration. Constraint: no new dependencies.`;
/** Asks the sandbox's proxy for each host; names ending in .invalid never resolve, so nothing leaves the machine. */
const ask = (...hosts: string[]) => hosts.map((h) => `curl -s -o /dev/null --max-time 5 https://${h}/ || true`).join('; ');

/** A driver with a real sandbox, whose developer opens connections and calls factory-run before its scripted work. */
class ConnectingDriver extends MockDriver {
  readonly script: string;
  constructor(script: string) { super(0); this.script = script; }
  access(): DriverAccess & { bin: string } { return { bin: process.execPath, hosts: ['listed.invalid'], read: [], write: [], env: {} }; }
  override async run(req: DriverRequest) {
    if (req.contract.role === 'developer') await req.exec('/bin/sh', ['-c', this.script], { cwd: req.cwd, env: req.env, timeoutMs: 60_000, maxOutputBytes: 100_000 });
    return super.run(req);
  }
}

async function run(script: string, tweak: (f: Factory) => void = () => {}) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-shadow-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  config.sandbox.installHosts = ['packages.invalid'];
  const factory = new Factory(createDeps(config, { mock: new ConnectingDriver(script) }));
  factory.boot(); factory.startSetup();
  for (const a of ['mock', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const m = structuredClone(factory.manifest()!);
  m.repos[0]!.installCommand = ask('packages.invalid', 'elsewhere.invalid');
  factory.manifest = () => m;
  tweak(factory);
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await factory.idle();
  const runId = factory.projector.state.works[workId].runIds[0];
  return { status: factory.projector.state.runs[runId].status, events: [...factory.deps.ledger.stream(runStream(runId))] };
}

test('a run judges what its installs and its agents reach and run in a real sandbox, and the policies agree', T, async () => {
  const { status, events } = await run(`${ask('listed.invalid', 'other.invalid')}; factory-run test; factory-run test 'a b'`);
  assert.equal(status, 'completed');
  const dev = events.find((e) => e.type === 'stage.started' && e.payload.role === 'developer')!.payload.stageId;
  const judged = (check: string) => events.filter((e) => e.type === 'policy.decided' && e.payload.stageId === dev && e.payload.check === check)
    .map((e) => { assert.equal(e.actor, 'factory:policy'); return `${String(e.payload.principal).split('::')[0]} ${e.payload.resource} ${e.payload.decision}`; });
  assert.deepEqual(judged('connect').sort(), [
    'Agent Host::"listed.invalid:443" allow', 'Agent Host::"other.invalid:443" deny',
    'Factory Host::"elsewhere.invalid:443" deny', 'Factory Host::"packages.invalid:443" allow',
  ]);
  assert.deepEqual(judged('run'), ['Agent Command::"test" allow', 'Agent Command::"test" deny']);
  assert.deepEqual(events.filter((e) => e.type === 'policy.mismatch'), []);
});

test('a cancelled run records no connection or factory-run call after run.cancelled', T, async () => {
  let sent = false;
  const { events } = await run(`${ask('listed.invalid', 'other.invalid')}; factory-run test`, (f) => {
    const append = f.deps.ledger.append.bind(f.deps.ledger);
    f.deps.ledger.append = (e) => { // cancel as the first of the developer's two connections is judged
      const r = append(e);
      if (!sent && e.payload.check === 'connect' && e.payload.role === 'developer') { sent = true; f.cancelRun(e.stream.slice(4)); }
      return r;
    };
  });
  const types = events.map((e) => e.type);
  assert.ok(sent && types.includes('run.cancelled'));
  assert.deepEqual(types.slice(types.indexOf('run.cancelled')).filter((t) => t.startsWith('policy.')), []);
});
