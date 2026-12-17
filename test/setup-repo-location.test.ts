import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { currentDraft, emptyDraft, SetupInputError, verifiedManifest } from '../src/agents/analyst.ts';
import { checkRepoLocation } from '../src/agents/repo-location.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

const ROOT = join(import.meta.dirname, '..');
const errorFor = (raw: string) => { const r = checkRepoLocation(raw); return r.ok ? '' : r.error; };
const HINT = 'Check that the URL names one repository (owner/repo) and that gh, SSH or your credential helper can read it.';

/** Mock driver whose analyst extraction reports exactly the given repo locations. */
class StubDriver extends MockDriver {
  locations: string[] | undefined;
  override async run(req: DriverRequest): Promise<DriverResult> {
    const r = await super.run(req);
    if (req.contract.role === 'analyst' && this.locations) (r.output as Record<string, unknown>).repoLocations = this.locations;
    return r;
  }
}

function setup() {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-loc-'));
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  const driver = new StubDriver(0);
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot();
  return { base, driver, factory };
}

function withRepos(factory: Factory, ...locations: string[]) {
  const repos = locations.map((location, i) => ({ id: `r${i}`, name: `r${i}`, location }));
  const draft = emptyDraft(factory.deps);
  // Local only: with PR opening on, verify also requires `gh auth status`, which CI runners don't have.
  factory.editDraft({ ...draft, repos, permissions: { ...draft.permissions, push: false, openPr: 'none' } });
}

/** Rewrites github.com to a closed local port so a stray git run fails fast without network. */
async function offline<T>(base: string, fn: () => Promise<T>): Promise<T> {
  const home = process.env.HOME;
  writeFileSync(join(base, '.gitconfig'), '[url "http://127.0.0.1:1/"]\n\tinsteadOf = https://github.com/\n');
  process.env.HOME = base;
  try { return await fn(); } finally { process.env.HOME = home; }
}

const repoAccess = (factory: Factory, target: string) =>
  factory.deps.ledger.stream('env').filter((e) => e.type === 'env.probe.result' && e.payload.id === 'repo-access' && e.payload.target === target).at(-1)?.payload as { ok: boolean; detail: string } | undefined;

test('addRepo rejects a namespace without writing to the ledger', { timeout: 10_000 }, () => {
  const { factory } = setup();
  const before = factory.deps.ledger.all().length;
  assert.throws(() => factory.addRepo({ location: 'https://github.com/someone' }), (e: unknown) => e instanceof SetupInputError && e.message === errorFor('https://github.com/someone'));
  assert.equal(factory.deps.ledger.all().length, before);
});

test('addRepo stores the normalised location', { timeout: 10_000 }, () => {
  const { factory } = setup();
  const repo = factory.addRepo({ location: 'https://github.com/o/r/tree/main' });
  assert.equal(repo.location, 'https://github.com/o/r');
  assert.deepEqual(currentDraft(factory.deps).draft.repos.map((r) => r.location), ['https://github.com/o/r']);
});

test('duplicate check ignores a trailing .git', { timeout: 10_000 }, () => {
  const { factory } = setup();
  withRepos(factory, 'https://github.com/o/r');
  assert.throws(() => factory.addRepo({ location: 'https://github.com/o/r.git' }), (e: unknown) => e instanceof SetupInputError && /already in the landscape/.test(e.message));
});

test('duplicate check ignores host case', { timeout: 10_000 }, () => {
  const { factory } = setup();
  withRepos(factory, 'https://github.com/o/r');
  assert.throws(() => factory.addRepo({ location: 'https://GitHub.com/o/r' }), (e: unknown) => e instanceof SetupInputError && /already in the landscape/.test(e.message));
});

test('chat path skips invalid locations and tells the user', { timeout: 10_000 }, async () => {
  const { driver, factory } = setup();
  factory.startSetup();
  await factory.setupAnswer('mock please, already logged in');
  const seen = factory.projector.state.setup.messages.length;
  driver.locations = ['https://github.com/o/r', 'https://github.com/daneb'];
  await factory.setupAnswer('https://github.com/o/r and https://github.com/daneb');
  assert.deepEqual(currentDraft(factory.deps).draft.repos.map((r) => r.location), ['https://github.com/o/r']);
  const said = factory.projector.state.setup.messages.slice(seen).filter((m) => m.from === 'analyst').map((m) => m.text).join('\n');
  assert.match(said, /skipp/i);
  assert.ok(said.includes('https://github.com/daneb'), said);
  assert.ok(said.includes(errorFor('https://github.com/daneb')), said);
});

test('chat follow-up includes errors when every location is rejected', { timeout: 10_000 }, async () => {
  const { driver, factory } = setup();
  factory.startSetup();
  await factory.setupAnswer('mock please, already logged in');
  driver.locations = ['https://github.com/daneb'];
  await factory.setupAnswer('https://github.com/daneb');
  assert.equal(currentDraft(factory.deps).draft.repos.length, 0);
  const last = factory.projector.state.setup.messages.at(-1)!.text;
  assert.match(last, /I didn't catch a repo path or URL/);
  assert.ok(last.includes(errorFor('https://github.com/daneb')), last);
});

test('verify fails a legacy invalid repo without running git', { timeout: 20_000 }, async () => {
  const { base, factory } = setup();
  withRepos(factory, 'https://github.com/someone');
  assert.equal(await offline(base, () => factory.verify()), false);
  const probe = repoAccess(factory, 'r0');
  assert.equal(probe?.ok, false);
  assert.ok(probe.detail.includes(errorFor('https://github.com/someone')), probe.detail);
  assert.ok(probe.detail.includes('Remove it from the Repositories panel'), probe.detail);
  assert.doesNotMatch(probe.detail, /unable to access|fatal/i, 'git must not run for this repo');
});

test('previously verified manifest stays in force after a failed verify', { timeout: 120_000 }, async () => {
  const { base, factory } = setup();
  const first = join(base, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), first], { stdio: 'ignore' });
  withRepos(factory, first);
  assert.equal(await factory.verify(), true);
  withRepos(factory, first, 'https://github.com/someone');
  assert.equal(await offline(base, () => factory.verify()), false);
  assert.ok(repoAccess(factory, 'r1')?.detail.includes(errorFor('https://github.com/someone')));
  assert.deepEqual(verifiedManifest(factory.deps)?.repos.map((r) => r.location), [first]);
});

test('ls-remote failure keeps stderr and adds a hint', { timeout: 60_000 }, async () => {
  const { factory } = setup();
  withRepos(factory, 'http://127.0.0.1:1/o/r.git');
  assert.equal(await factory.verify(), false);
  const probe = repoAccess(factory, 'r0');
  assert.match(probe?.detail ?? '', /127\.0\.0\.1[\s\S]*Check that the URL names one repository/);
  assert.ok(probe!.detail.endsWith(HINT), probe!.detail);
});

test('setup location input uses the https placeholder', { timeout: 10_000 }, () => {
  const src = readFileSync(join(ROOT, 'web/src/views/Setup.tsx'), 'utf8');
  assert.ok(src.includes('placeholder="/Users/you/code/project  or  https://github.com/org/repo"'));
  assert.ok(!src.includes('git@github.com:org/repo.git'));
});
