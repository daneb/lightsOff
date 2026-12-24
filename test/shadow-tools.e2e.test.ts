import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { runAgent } from '../src/agents/runtime.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest } from '../src/drivers/types.ts';

const T = { timeout: 60_000 };
const REQUEST = `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"

Non-goals: transliteration. Constraint: no new dependencies.`;

/** Its developer also names `files` in edit calls. Only the calls are made: nothing is written. */
class EditingDriver extends MockDriver {
  readonly files: string[];
  constructor(files: string[]) { super(0); this.files = files; }
  override async run(req: DriverRequest) {
    if (req.contract.role === 'developer') for (const file_path of this.files) req.onEvent({ kind: 'tool_use', tool: 'Edit', category: 'edit', input: { file_path } });
    return super.run(req);
  }
}

async function run(files: string[], tweak: (f: Factory) => void = () => {}) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-shadow-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: new EditingDriver(files) }));
  factory.boot(); factory.startSetup();
  for (const a of ['mock', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  tweak(factory);
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await factory.idle();
  return [...factory.deps.ledger.stream(runStream(factory.projector.state.works[workId].runIds[0]))];
}

test('a tool call that names a test file is judged by the slice\'s own test files, and agrees with the monitor', T, async () => {
  const events = await run(['src/slugify.js', 'test/slugify.test.js']);
  const edits = events.filter((e) => e.type === 'agent.telemetry' && e.payload.name === 'tool.call').map((e) => e.payload.attributes as Record<string, unknown>)
    .filter((a) => a['agent.role'] === 'developer' && a['tool.name'] === 'Edit').map((a) => [a['policy.decision'], (a['policy.ids'] as string[]).includes('developer.no-tests')]);
  assert.deepEqual(edits.slice(0, 2), [['allow', false], ['deny', true]]);
  const denied = events.filter((e) => e.type === 'policy.decided' && e.payload.check === 'tool');
  assert.ok(denied.length > 0 && denied.every((e) => e.actor === 'factory:policy' && e.payload.decision === 'deny'));
  assert.deepEqual(events.filter((e) => e.type === 'policy.mismatch'), []);
});

test('a cancelled run records no judged tool call after run.cancelled', T, async () => {
  let cancelled = false;
  const events = await run(['notes/a.md', 'notes/b.md'], (f) => {
    const append = f.deps.ledger.append.bind(f.deps.ledger);
    f.deps.ledger.append = (e) => { // cancel as the first of the developer's two denied calls is recorded
      const r = append(e);
      if (!cancelled && e.payload.check === 'tool' && e.payload.role === 'developer') { cancelled = true; f.cancelRun(e.stream.slice(4)); }
      return r;
    };
  });
  const types = events.map((e) => e.type);
  assert.ok(cancelled && types.includes('run.cancelled'));
  assert.deepEqual(types.slice(types.indexOf('run.cancelled')).filter((t) => t.startsWith('policy.')), []);
});

for (const stream of ['run:run_1', 'work:wk_1']) {
  test(`on ${stream}, the policies judge a tool call by the principal its credential names`, T, async (t) => {
    const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-shadow-')), '.factory') });
    config.drivers.default = 'mock';
    const deps = createDeps(config, { mock: new EditingDriver(['notes/a.md']) });
    t.after(() => deps.ledger.close());
    await runAgent(deps, { contract: contractFor('developer', { config }), stream, stageId: 'st1', trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }, task: 't', artifacts: {} as never, issuedFor: {} });
    const events = [...deps.ledger.stream(stream)];
    const call = events.find((e) => e.type === 'agent.telemetry' && e.payload.name === 'tool.call')!.payload.attributes as Record<string, unknown>;
    const [hash] = events.find((e) => e.type === 'policy.decided' && e.payload.check === 'tool')!.payload.requestHashes as string[];
    const { principal } = JSON.parse(String(deps.blobs.get(hash))) as { principal: { type: string; id: string } };
    assert.equal(`${principal.type}::"${principal.id}"`, call['agent.principal']);
  });
}
