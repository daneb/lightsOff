import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';

const ROOT = join(import.meta.dirname, '..');
const hasBun = spawnSync('bun', ['--version']).status === 0;
const hasCargo = spawnSync('cargo', ['--version']).status === 0;

const REQUEST = `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"

Non-goals: transliteration. Constraint: no new dependencies.`;

/** Set up a demo repo of `kind`, verify it, run the slugify work item, and return what happened. */
async function runOn(kind: 'rust' | 'npm-deps' | 'bun') {
  const base = mkdtempSync(join(tmpdir(), `lightsoff-${kind}-`));
  const repo = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo, kind], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  factory.boot();
  factory.startSetup();
  for (const a of ['mock please, already logged in', repo, 'local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const setup = factory.projector.state.setup;
  assert.equal(setup.status, 'verified', JSON.stringify(setup.probes, null, 2));

  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await new Promise((r) => setTimeout(r, 200));
  await factory.idle();
  const work = factory.projector.state.works[workId];
  const run = factory.projector.state.runs[work.runIds[0]];
  assert.equal(run?.status, 'completed', `${run?.haltReason} ${JSON.stringify(run?.stages.map((s) => [s.role, s.status, s.gates.filter((g) => !g.passed)]))}`);

  const mirror = join(config.home, 'mirrors', readdirSync(join(config.home, 'mirrors'))[0]);
  const changed = execFileSync('git', ['-C', mirror, 'diff', '--name-only', 'main', `factory/${workId}/s1`], { encoding: 'utf8' }).trim().split('\n');
  return { setup, run, changed, repo };
}

test('rust: a Cargo crate verifies and goes through the full pipeline', { skip: !hasCargo && 'cargo not installed', timeout: 300_000 }, async () => {
  const { setup, run, changed, repo } = await runOn('rust');
  const profile = setup.probes.find((p) => p.id === 'repo-profile')!;
  assert.match(profile.detail, /rust/);
  assert.match(profile.detail, /cargo test/);
  assert.ok(setup.probes.some((p) => p.id === 'repo-install' && p.ok && /cargo fetch/.test(p.detail)));

  const red = run.stages.flatMap((s) => s.gates).find((g) => g.gate === 'tests-red')!;
  assert.match(red.detail, /implementation does not exist yet/);
  assert.deepEqual(changed.sort(), ['src/lib.rs', 'src/slugify.rs', 'tests/slugify.rs']);
  assert.equal(execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }), '', 'user checkout untouched');
});

test('bun: a repo with a bun.lock installs with bun and runs its tests through it', { skip: (!hasBun && 'bun not installed') || (!!process.env.FACTORY_SANDBOXED && 'Bun must list parent folders, which the outer sandbox hides'), timeout: 120_000 }, async () => {
  const { setup, changed } = await runOn('bun');
  assert.ok(setup.probes.some((p) => p.id === 'repo-install' && p.ok && /bun install --frozen-lockfile/.test(p.detail)), JSON.stringify(setup.probes));
  assert.deepEqual(changed.sort(), ['src/index.js', 'src/slugify.js', 'test/slugify.test.js']);
});

test('npm: a repo with a package-lock installs with npm ci and keeps node_modules out of the branch', { timeout: 120_000 }, async () => {
  const { setup, changed } = await runOn('npm-deps');
  assert.ok(setup.probes.some((p) => p.id === 'repo-install' && p.ok && /npm ci --ignore-scripts/.test(p.detail)), JSON.stringify(setup.probes));
  assert.deepEqual(changed.sort(), ['src/index.js', 'src/slugify.js', 'test/slugify.test.js']);
});
