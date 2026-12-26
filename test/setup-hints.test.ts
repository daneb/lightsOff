import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { probeHint } from '../src/agents/probe-hints.ts';
import { MockDriver } from '../src/drivers/mock.ts';

const ROOT = join(import.meta.dirname, '..');
const LIMIT = { timeout: 15_000 };

class MissingClaudeDriver extends MockDriver {
  override async probe() {
    return { installed: false, authenticated: false, version: '', detail: 'spawn claude ENOENT' };
  }
}

type Payload = Record<string, unknown> & { id: string; target?: string; ok: boolean; detail?: string; hint?: string };
let factory: Factory;

const probeEvents = () => factory.deps.ledger.all().filter((e) => e.type === 'env.probe.result').map((e) => e.payload as Payload);
const notReady = () => factory.projector.state.setup.messages.map((m) => m.text).find((t) => t.includes('Not ready yet')) ?? '';

before(async () => {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-hints-'));
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  factory = new Factory(createDeps(config, { mock: new MockDriver(0), 'claude-code': new MissingClaudeDriver(0) }));
  factory.boot();
  factory.startSetup();
  await factory.setupAnswer('claude code, already logged in');
  await factory.setupAnswer(join(base, 'does-not-exist'));
  await factory.setupAnswer('local only, no push and no pr');
  await factory.setupAnswer('defaults are fine');
}, LIMIT);

test('failed driver probe event carries the probeHint remediation hint', LIMIT, () => {
  const driver = probeEvents().find((p) => p.id === 'driver')!;
  assert.equal(driver.hint, probeHint(driver));
  assert.equal(driver.hint, 'Install Claude Code (the `claude` CLI) and make sure it is on PATH, then re-run verification.');
});

test('setup.probes projection copies the hint of the driver probe', LIMIT, () => {
  const driver = (factory.projector.state.setup.probes as Payload[]).find((p) => p.id === 'driver')!;
  assert.equal(driver.hint, 'Install Claude Code (the `claude` CLI) and make sure it is on PATH, then re-run verification.');
});

test('repo-access probe event without a hint has no hint key at all', LIMIT, () => {
  const repo = probeEvents().find((p) => p.id === 'repo-access')!;
  assert.equal(repo.ok, false);
  assert.equal('hint' in repo, false);
});

test('the blocked event carries the hint of each failed probe that has one', LIMIT, () => {
  const blocked = factory.deps.ledger.all().find((e) => e.type === 'env.manifest.blocked')!.payload as { failed: Payload[] };
  assert.deepEqual(blocked.failed.map((f) => [f.id, f.hint]), [['driver', probeHint(blocked.failed[0])], ['repo-access', undefined]]);
  assert.ok(blocked.failed[0].hint);
  assert.equal('hint' in blocked.failed[1], false);
});

test('Not ready yet message appends the hint after the failed driver detail', LIMIT, () => {
  assert.ok(notReady().includes('- **driver** (claude-code): spawn claude ENOENT (SSO attested by user) — Install Claude Code (the `claude` CLI) and make sure it is on PATH, then re-run verification.'), notReady());
});

test('Not ready yet message shows repo-access detail with no hint after it', LIMIT, () => {
  const line = notReady().split('\n').find((l) => l.startsWith('- **repo-access**')) ?? '';
  const repo = probeEvents().find((p) => p.id === 'repo-access')!;
  assert.equal(line, `- **repo-access** (${repo.target}): ${repo.detail}`);
});

test('Setup view renders the hint under the detail of failed probes', LIMIT, () => {
  const src = readFileSync(join(ROOT, 'web/src/views/Setup.tsx'), 'utf8');
  assert.ok(src.includes('{!p.ok && p.hint && <div className="xs"><Md text={p.hint} /></div>}'));
});
