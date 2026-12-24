import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { evaluatorVersion } from '../src/agents/policy-record.ts';
import { runAgent, stageClaims } from '../src/agents/runtime.ts';
import { issue } from '../src/contracts/contract.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { Driver } from '../src/drivers/types.ts';

const T = { timeout: 20_000 };
const NOW = 1_700_000_000_000;

function config(t: TestContext): FactoryConfig {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-polrec-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const c: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  c.sandbox.mode = 'none';
  return c;
}

function booted(t: TestContext) {
  const deps = createDeps(config(t), { mock: new MockDriver(0) });
  t.after(() => deps.ledger.close());
  const before = deps.ledger.head.seq;
  new Factory(deps).boot();
  return { deps, added: deps.ledger.all().filter((e) => e.seq > before) };
}

test('AC1: boot appends exactly one policy.loaded on stream factory by actor factory', T, (t) => {
  const { added } = booted(t);
  const loaded = added.filter((e) => e.type === 'policy.loaded');
  assert.deepEqual(loaded.map((e) => [e.stream, e.actor]), [['factory', 'factory']]);
});

test('AC1: policy.loaded is the first event boot appends, before factory.booted', T, (t) => {
  const { added } = booted(t);
  assert.equal(added[0]?.type, 'policy.loaded');
  assert.ok(added.findIndex((e) => e.type === 'factory.booted') > 0);
});

test('AC1: policy.loaded comes before boot deals with a run that was in flight', T, (t) => {
  const deps = createDeps(config(t), { mock: new MockDriver(0) });
  t.after(() => deps.ledger.close());
  deps.ledger.append({ stream: 'run:run_old', type: 'run.started', actor: 'factory', payload: { runId: 'run_old', workId: 'wk_old', title: 't' } });
  new Factory(deps).boot();
  const types = deps.ledger.all().map((e) => e.type);
  assert.deepEqual(types.slice(0, 3), ['run.started', 'policy.loaded', 'run.abandoned']);
});

test('AC1: policy.loaded payload is exactly { policyHash, evaluator, files } with name and sha256 per file in load order', T, (t) => {
  const { deps, added } = booted(t);
  const loaded = added.find((e) => e.type === 'policy.loaded');
  assert.deepEqual(loaded?.payload, {
    policyHash: deps.policies.hash,
    evaluator: evaluatorVersion(),
    files: deps.policies.files.map((f) => ({ name: f.name, sha256: f.sha256 })),
  });
});

test('AC1: each loaded policy file text is in the blob store under its sha256', T, (t) => {
  const { deps } = booted(t);
  assert.ok(deps.policies.files.length > 0);
  assert.deepEqual(deps.policies.files.map((f) => deps.blobs.get(f.sha256)), deps.policies.files.map((f) => f.text));
});

test('AC2: boot with a broken ledger chain appends no policy.loaded', T, (t) => {
  const c = config(t);
  const first = createDeps(c, { mock: new MockDriver(0) });
  first.ledger.append({ stream: 'factory', type: 'test.seed', actor: 'factory', payload: { n: 1 } });
  first.ledger.close();
  const db = new DatabaseSync(join(c.home, 'ledger.db'));
  db.exec("DROP TRIGGER events_no_update; UPDATE events SET payload = '{\"tampered\":true}' WHERE seq = 1;");
  db.close();
  const deps = createDeps(c, { mock: new MockDriver(0) });
  t.after(() => deps.ledger.close());
  const r = new Factory(deps).boot();
  assert.equal(r.chainOk, false);
  assert.equal(deps.ledger.all().filter((e) => e.type === 'policy.loaded').length, 0);
});

function evalDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'lightsoff-evalver-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'b.ts'), 'export const b = 2;\n');
  writeFileSync(join(dir, 'base.cedar'), 'permit (principal, action, resource);\n');
  return dir;
}

test('AC3: the same directory contents give the same evaluatorVersion', T, (t) => {
  const dir = evalDir(t);
  assert.equal(evaluatorVersion(dir), evaluatorVersion(dir));
});

test('AC3: evaluatorVersion returns a sha256 hex string', T, (t) => {
  assert.match(evaluatorVersion(evalDir(t)), /^[a-f0-9]{64}$/);
});

const ac3: [string, (d: string) => void, boolean][] = [
  ['editing a .ts file', (d) => writeFileSync(join(d, 'a.ts'), 'export const a = 3;\n'), true],
  ['adding a .ts file', (d) => writeFileSync(join(d, 'c.ts'), 'export const c = 1;\n'), true],
  ['renaming a .ts file', (d) => renameSync(join(d, 'b.ts'), join(d, 'z.ts')), true],
  ['editing a non-.ts file', (d) => writeFileSync(join(d, 'base.cedar'), 'forbid (principal, action, resource);\n'), false],
  ['adding a non-.ts file', (d) => writeFileSync(join(d, 'extra.cedar'), 'permit (principal, action, resource);\n'), false],
  ['renaming a non-.ts file', (d) => renameSync(join(d, 'base.cedar'), join(d, 'other.cedar')), false],
  ['adding a .ts file in a subdirectory', (d) => { mkdirSync(join(d, 'sub')); writeFileSync(join(d, 'sub', 'd.ts'), 'export const d = 1;\n'); }, false],
];
for (const [what, mutate, changes] of ac3) {
  test(`AC3: ${what} ${changes ? 'changes' : 'does not change'} evaluatorVersion`, T, (t) => {
    const dir = evalDir(t);
    const before = evaluatorVersion(dir);
    mutate(dir);
    assert.equal(evaluatorVersion(dir) !== before, changes);
  });
}

test('AC3: the default directory is src/safety/policy', T, () => {
  assert.equal(evaluatorVersion(), evaluatorVersion(join(import.meta.dirname, '..', 'src', 'safety', 'policy')));
});

const stub: Driver = {
  name: 'claude-code',
  probe: async () => ({ installed: true, authenticated: true, detail: '' }),
  run: async () => ({ ok: true, rawText: 'done', exitCode: 0, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } }),
} as Driver;

async function turn(t: TestContext) {
  const c = config(t);
  const deps = createDeps(c, { 'claude-code': stub });
  deps.config.drivers.default = 'claude-code';
  t.after(() => deps.ledger.close());
  const out = await runAgent(deps, {
    contract: contractFor('reviewer', { config: c }), stream: 'run:pol', stageId: 'st_pol', trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) },
    task: 't', artifacts: {} as never, cwd: join(c.home, 'work'), issuedFor: { runId: 'run_pol' },
  });
  const events = deps.ledger.stream('run:pol');
  const payload = (type: string) => events.find((e) => e.type === type)?.payload as Record<string, unknown>;
  return { deps, out, contractIssued: payload('contract.issued'), identityIssued: payload('identity.issued') };
}

test('AC4: contract.issued payload has policyHash equal to deps.policies.hash', T, async (t) => {
  const { deps, contractIssued } = await turn(t);
  assert.equal(contractIssued.policyHash, deps.policies.hash);
});

test('AC4: contract.issued keeps the contract object and its hash unchanged', T, async (t) => {
  const { out, contractIssued } = await turn(t);
  assert.deepEqual(contractIssued.contract, out.contract);
  assert.equal((contractIssued.contract as { hash: string }).hash, out.contract.hash);
});

test('AC4: identity.issued claims carry policyHash equal to deps.policies.hash', T, async (t) => {
  const { deps, identityIssued } = await turn(t);
  assert.equal((identityIssued.claims as { policyHash?: string }).policyHash, deps.policies.hash);
});

const contract = issue(contractFor('reviewer', { config: DEFAULT_CONFIG }), { runId: 'run_x', stageId: 'st_x', workId: 'wk_x' });
const inv = { stream: 'run:x', stageId: 'st_x', issuedFor: contract.issuedFor };

test('AC5: stageClaims without policyHash has no policyHash key at all', T, () => {
  const c = stageClaims(inv, contract, 'mock', false, [], NOW);
  assert.equal(Object.hasOwn(c, 'policyHash'), false);
});

test('AC5: stageClaims with policyHash sets it on the claims', T, () => {
  const c = stageClaims(inv, contract, 'mock', false, [], NOW, 'f'.repeat(64));
  assert.equal(c.policyHash, 'f'.repeat(64));
});
