import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STREAM } from '../src/agents/analyst.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { shadowConnections } from '../src/agents/shadow-network.ts';
import type { Shadow } from '../src/agents/shadow.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import { loadPolicies } from '../src/safety/policy/load.ts';
import { sandboxState } from '../src/sandbox/sandbox.ts';

const state = await sandboxState(DEFAULT_CONFIG);
const E2E = { skip: state.ok && state.kind === 'inherited' && 'already inside a factory sandbox', timeout: 60_000 };
const UNIT = { timeout: 10_000 };
/** Names ending in .invalid never resolve, so nothing leaves the machine. */
const ask = (...hosts: string[]) => hosts.map((h) => `curl -s -o /dev/null --max-time 5 https://${h}/ || true`).join('; ');

const shadow = () => {
  const events: [string, Record<string, unknown>][] = [];
  const s: Shadow = { policies: loadPolicies(), blobs: { put: () => 'h' }, record: (type, payload) => { events.push([type, payload]); } };
  return { s, events };
};

test('shadowConnections with an install caller holding a repoId records check, principal and repoId, and no stageId', UNIT, () => {
  const { s, events } = shadow();
  shadowConnections(s, { install: { repoId: 'r1' } })({ host: 'packages.invalid', port: 443, allowed: true }, ['packages.invalid']);
  const [type, payload] = events[0]!;
  assert.equal(type, 'policy.decided');
  assert.deepEqual([payload.check, payload.principal, payload.repoId], ['connect', 'Factory::"install"', 'r1']);
  assert.equal('stageId' in payload, false);
});

test('shadowConnections with an install caller holding a stageId records it as today, with no repoId key', UNIT, () => {
  const { s, events } = shadow();
  shadowConnections(s, { install: { stageId: 'st_inst' } })({ host: 'packages.invalid', port: 443, allowed: true }, ['packages.invalid']);
  const [type, payload] = events[0]!;
  assert.equal(type, 'policy.decided');
  assert.deepEqual([payload.check, payload.principal, payload.stageId], ['connect', 'Factory::"install"', 'st_inst']);
  assert.equal('repoId' in payload, false);
});

/** Sets up a factory for the demo repo, then re-verifies with an install that reaches a listed and an unlisted host. */
async function verifyWithInstall(tweak: (f: Factory) => void = () => {}) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-shadow-setup-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  config.sandbox.installHosts = ['packages.invalid'];
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  factory.boot(); factory.startSetup();
  for (const a of ['mock', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const draft = structuredClone(factory.projector.state.setup.draft as { repos: { id: string; installCommand?: string }[] });
  draft.repos[0]!.installCommand = ask('packages.invalid', 'elsewhere.invalid');
  factory.editDraft(draft as never);
  tweak(factory);
  const verified = await factory.verify();
  const all = [...factory.deps.ledger.stream(STREAM)];
  const events = all.slice(all.map((e) => e.type).lastIndexOf('env.probe.started'));
  const install = events.find((e) => e.type === 'env.probe.result' && e.payload.id === 'repo-install');
  return { verified, events, install, repoId: draft.repos[0]!.id };
}

test('setup verification records one allow and one deny for the install connections, with no mismatch, and still verifies', E2E, async () => {
  const { verified, events, install, repoId } = await verifyWithInstall();
  assert.equal(verified, true);
  assert.equal(install?.payload.ok, true);
  const decided = events.filter((e) => e.type === 'policy.decided');
  assert.deepEqual(decided.map((e) => e.payload.decision).sort(), ['allow', 'deny']);
  assert.deepEqual(decided.map((e) => [e.actor, e.payload.check, e.payload.principal, e.payload.repoId, 'stageId' in e.payload]),
    [0, 1].map(() => ['factory:policy', 'connect', 'Factory::"install"', repoId, false]));
  assert.deepEqual(events.filter((e) => e.type === 'policy.mismatch'), []);
});

test('setup verification with broken policies still installs and verifies; shadow failures stay in the ledger', E2E, async () => {
  const { verified, install, events } = await verifyWithInstall((f) => { f.deps.policies = undefined as never; });
  assert.equal(verified, true);
  assert.equal(install?.payload.ok, true);
  assert.ok(events.some((e) => e.type === 'policy.mismatch'));
});
