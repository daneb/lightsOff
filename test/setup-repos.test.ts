import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { outputTail } from '../src/agents/analyst.ts';
import { MockDriver } from '../src/drivers/mock.ts';

const ROOT = join(import.meta.dirname, '..');

test('repos can be added and removed after setup, and each is verified', { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-repos-'));
  const first = join(base, 'textkit');
  const second = join(base, 'other', 'textkit'); // same last segment: the id must not collide
  for (const r of [first, second]) execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), r], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  factory.boot();
  factory.startSetup();
  for (const a of ['mock please, already logged in', first, 'local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  assert.equal(factory.projector.state.setup.status, 'verified');

  const repos = () => (factory.projector.state.setup.manifest as { repos: { id: string }[] }).repos;
  const added = factory.addRepo({ location: second });
  assert.notEqual(added.id, repos()[0].id);
  assert.equal(await factory.verify(), true);
  assert.equal(repos().length, 2);

  assert.throws(() => factory.addRepo({ location: second }), /already in the landscape/);
  assert.throws(() => factory.addRepo({ location: `https://bob:${'ghp_'}${'x'.repeat(36)}@github.com/o/r.git` }), /credential/);
  assert.throws(() => factory.addRepo({ location: '  ' }), /path or a git URL/);

  // A repo with a failing baseline blocks the new verification but keeps the last verified landscape.
  const broken = join(base, 'broken');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), broken], { stdio: 'ignore' });
  const b = factory.addRepo({ location: broken, testCommand: 'false' });
  assert.equal(await factory.verify(), false);
  assert.equal(repos().length, 2, 'previous verified manifest still in force');

  assert.equal(factory.removeRepo(b.id), 2);
  assert.equal(await factory.verify(), true);

  // After the interview, the chat takes change requests instead of re-asking the last question.
  const said = () => factory.projector.state.setup.messages.at(-1)!.text;
  await factory.setupAnswer('Can we add a new repo?');
  assert.match(said(), /paste its local path or git URL/);
  const third = join(base, 'third');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), third], { stdio: 'ignore' });
  await factory.setupAnswer(`Please add ${third}`);
  assert.equal(factory.projector.state.setup.status, 'verified');
  assert.equal(repos().length, 3);
  assert.ok(factory.removeRepo(repos().find((r) => r.id.includes('third'))!.id) === 2);
  assert.equal(await factory.verify(), true);
  assert.equal(factory.deps.ledger.verifyChain().ok, true);
});

test('probe output keeps whole trailing lines, without colour codes', () => {
  const out = outputTail('a\nb\n\u001b[31mnpm error\u001b[0m missing lockfile\n\n\n', 2);
  assert.equal(out, 'b\nnpm error missing lockfile');
});
