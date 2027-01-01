import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

const FILE = 'src/slugify.js';
const BAD = '// LINT-BAD\n';
// Fails with a message that names the source file while the marker is in it.
const LINT = `node -e "const f='${FILE}',fs=require('fs');if(fs.existsSync(f)&&fs.readFileSync(f,'utf8').includes('LINT-BAD')){console.log(f+':9:1: error: written too long');process.exit(2)}"`;
type Mode = 'fix' | 'keep' | 'red';

/** A developer whose first change fails the static check; its second turn does what `mode` says. */
class Sloppy extends MockDriver {
  prompts: string[] = [];
  readonly mode: Mode;
  constructor(mode: Mode) { super(0); this.mode = mode; }
  override async run(req: DriverRequest): Promise<DriverResult> {
    const out = await super.run(req);
    if (req.contract.role !== 'developer') return out;
    this.prompts.push(req.prompt);
    const file = join(req.cwd, FILE);
    if (this.mode === 'red') writeFileSync(file, `export const slugify = () => 'wrong';\n${BAD}`);
    else if (this.prompts.length === 1 || this.mode === 'keep') appendFileSync(file, BAD);
    else writeFileSync(file, readFileSync(file, 'utf8').replaceAll(BAD, ''));
    return out;
  }
}

async function run(mode: Mode) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-lint-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const driver = new Sloppy(mode);
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot(); factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const draft = structuredClone(factory.projector.state.setup.draft as { repos: { lintCommand?: string }[] });
  draft.repos[0].lintCommand = LINT;
  factory.editDraft(draft as never);
  assert.equal(await factory.verify(), true);
  const request = 'Add a slugify(text) function to textkit.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"';
  const workId = await factory.submitWork({ title: 'slugify', request, mode: 'request' });
  await factory.idle();
  const runId = factory.projector.state.works[workId].runIds[0];
  const events = factory.deps.ledger.stream(runStream(runId)) as unknown as { type: string; payload: Record<string, unknown> }[];
  return { status: factory.projector.state.runs[runId].status, prompts: driver.prompts, corrected: events.filter((e) => e.type === 'stage.corrected').map((e) => e.payload) };
}

const T = { timeout: 120_000 };

test('lint correction: the developer is told to run the static check, and fixes what it reports in one more turn', T, async () => {
  const r = await run('fix');
  assert.equal(r.status, 'completed');
  assert.equal(r.prompts.length, 2);
  assert.match(r.prompts[0], /Run `factory-run lint` too: your change must pass it\./);
  assert.match(r.prompts[1], /`factory-run lint` fails on your change/);
  assert.ok(r.prompts[1].includes(`${FILE}:9:1: error: written too long`), 'the output reaches the developer');
  assert.deepEqual(r.corrected.map((c) => [c.role, c.reason, c.passed]), [['developer', 'lint', true]]);
});

test('lint correction: a check that still fails after that turn fails the run', T, async () => {
  const r = await run('keep');
  assert.equal(r.status, 'failed');
  assert.equal(r.prompts.length, 2);
  assert.deepEqual(r.corrected.map((c) => [c.reason, c.passed]), [['lint', false]]);
});

test('lint correction: failing tests as well give no extra turn', T, async () => {
  const r = await run('red');
  assert.equal(r.status, 'failed');
  assert.equal(r.prompts.length, 1);
  assert.deepEqual(r.corrected, []);
});
