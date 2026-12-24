import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps, type FactoryDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { runAgent, type AgentInvocation } from '../src/agents/runtime.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { Driver, DriverRequest, DriverResult } from '../src/drivers/types.ts';

const T = { timeout: 20_000 };
const STREAM = 'run:cid';

// ── AC1: runAgent's outcome carries the turn identity ──

const stub: Driver = {
  name: 'claude-code',
  probe: async () => ({ installed: true, authenticated: true, detail: '' }),
  run: async () => ({ ok: true, rawText: 'done', exitCode: 0, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } }),
} as Driver;

function setup(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-cid-'));
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.sandbox.mode = 'none';
  const deps = createDeps(config, { 'claude-code': stub });
  deps.config.drivers.default = 'claude-code';
  t.after(() => { deps.ledger.close(); rmSync(base, { recursive: true, force: true }); });
  const inv: AgentInvocation = {
    contract: contractFor('reviewer', { config }),
    stream: STREAM, stageId: 'st_cid', trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }, task: 't', artifacts: {} as never,
    cwd: join(base, 'work'), issuedFor: { runId: 'run_cid' },
  };
  return { deps, inv };
}

const issuedEvents = (deps: FactoryDeps) => deps.ledger.stream(STREAM).filter((e) => e.type === 'identity.issued');
const ident = (e: LedgerEvent) => { const p = e.payload as Record<string, unknown>; return { principal: p.principal, credentialId: p.credentialId }; };

test('AC1: the AgentOutcome principal and credentialId equal those in the turn identity.issued event', T, async (t) => {
  const { deps, inv } = setup(t);
  const out = await runAgent(deps, inv);
  const [issued] = issuedEvents(deps);
  assert.ok(issued, 'identity.issued was appended');
  assert.deepEqual({ principal: out.principal, credentialId: out.credentialId }, ident(issued!));
});

test('AC1: each of two turns returns the identity of its own identity.issued event', T, async (t) => {
  const { deps, inv } = setup(t);
  const first = await runAgent(deps, inv);
  const second = await runAgent(deps, inv);
  const [a, b] = issuedEvents(deps);
  assert.deepEqual({ principal: first.principal, credentialId: first.credentialId }, ident(a!));
  assert.deepEqual({ principal: second.principal, credentialId: second.credentialId }, ident(b!));
  assert.notEqual(first.credentialId, second.credentialId);
});

test('AC1: the only new AgentOutcome fields are principal and credentialId', T, async (t) => {
  const { deps, inv } = setup(t);
  const out = await runAgent(deps, inv);
  assert.deepEqual(Object.keys(out).sort(), ['contract', 'credentialId', 'durationMs', 'error', 'gate', 'monitor', 'ok', 'output', 'principal', 'trips', 'usage']);
});

// ── AC2: stage commits name the stage identity, from one mock-driver run ──

const WRONG = 'tests/test_not_written_here';

/** The test engineer's first report names a file it never wrote, so its stage runs a correction turn (last turn ≠ first). */
class Claimer extends MockDriver {
  turns = 0;
  #first?: DriverResult;
  constructor() { super(0); }
  override async run(req: DriverRequest): Promise<DriverResult> {
    if (req.contract.role !== 'test-engineer') return super.run(req);
    if (++this.turns > 1) {
      const out = this.#first!.output as { testsAdded: { file: string }[] };
      return { ...this.#first!, output: { ...out, testsAdded: out.testsAdded.filter((x) => x.file !== WRONG) } };
    }
    const first = await super.run(req);
    const out = first.output as { testsAdded: { file: string; name: string; coversAc: string }[] };
    out.testsAdded = [...out.testsAdded, { file: WRONG, name: 'not written', coversAc: 'AC1' }];
    this.#first = first;
    return first;
  }
}

type Ev = { type: string; payload: Record<string, unknown> };
type Stage = { stageId: string; role: string; commit: string; trailers: [string, string][]; issued: Ev[]; contracts: Ev[] };

async function oneRun() {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-cid-e2e-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const driver = new Claimer();
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot(); factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const request = 'Add a slugify(text) function to textkit.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"';
  const workId = await factory.submitWork({ title: 'slugify', request, mode: 'request' });
  await factory.idle();
  const runId = factory.projector.state.works[workId].runIds[0]!;
  const events = factory.deps.ledger.stream(runStream(runId)) as unknown as Ev[];
  const mirror = join(config.home, 'mirrors', readdirSync(join(config.home, 'mirrors'))[0]!);
  const stages: Stage[] = events.filter((e) => e.type === 'stage.completed' && e.payload.commit).map((e) => {
    const { stageId, role, commit } = e.payload as { stageId: string; role: string; commit: string };
    const raw = execFileSync('git', ['-C', mirror, 'log', '-1', '--format=%(trailers:only,unfold)', commit], { encoding: 'utf8' });
    const trailers = raw.split('\n').filter(Boolean).map((l) => { const i = l.indexOf(': '); return [l.slice(0, i), l.slice(i + 2)] as [string, string]; });
    const ofStage = (type: string) => events.filter((x) => x.type === type && x.payload.stageId === stageId);
    return { stageId, role, commit, trailers, issued: ofStage('identity.issued'), contracts: ofStage('contract.issued') };
  });
  return { runId, stages, turns: driver.turns, seq: factory.deps.ledger.head.seq, policyHash: (factory.deps as Partial<FactoryDeps>).policies?.hash };
}

let shared: ReturnType<typeof oneRun> | undefined;
const result = () => (shared ??= oneRun());

test('AC2: a two-turn stage commit names the last turn identity, with the existing trailers first and unchanged', T, async () => {
  const { runId, stages, turns, policyHash } = await result();
  const te = stages.find((s) => s.role === 'test-engineer')!;
  assert.equal(turns, 2, 'the test engineer ran a correction turn');
  assert.equal(te.issued.length, 2);
  const last = te.issued.at(-1)!.payload as { principal: string; credentialId: string };
  const contract = (te.contracts.at(-1)!.payload as { contract: { contractId: string } }).contract.contractId;
  assert.deepEqual(te.trailers.map(([k]) => k), ['Factory-Run', 'Factory-Stage', 'Factory-Role', 'Factory-Contract', 'Factory-Ledger-Seq', 'Factory-Principal', 'Factory-Credential', 'Factory-Policy']);
  assert.deepEqual(te.trailers.slice(0, 4), [['Factory-Run', runId], ['Factory-Stage', te.stageId], ['Factory-Role', 'test-engineer'], ['Factory-Contract', contract]]);
  assert.match(te.trailers[4]![1], /^\d+$/);
  assert.deepEqual(te.trailers.slice(5), [['Factory-Principal', last.principal], ['Factory-Credential', last.credentialId], ['Factory-Policy', policyHash]]);
});

test('AC2: the two-turn stage commit credential is the last turn, not the first', T, async () => {
  const { stages } = await result();
  const te = stages.find((s) => s.role === 'test-engineer')!;
  const first = te.issued[0]!.payload as { credentialId: string };
  const credential = te.trailers.find(([k]) => k === 'Factory-Credential')?.[1];
  assert.ok(credential, 'Factory-Credential trailer present');
  assert.notEqual(credential, first.credentialId);
});

test('AC2: the developer single-turn stage commit names its identity.issued principal and credentialId after the five trailers', T, async () => {
  const { runId, stages, policyHash } = await result();
  const dev = stages.find((s) => s.role === 'developer')!;
  const last = dev.issued.at(-1)!.payload as { principal: string; credentialId: string };
  const contract = (dev.contracts.at(-1)!.payload as { contract: { contractId: string } }).contract.contractId;
  assert.deepEqual(dev.trailers.map(([k]) => k), ['Factory-Run', 'Factory-Stage', 'Factory-Role', 'Factory-Contract', 'Factory-Ledger-Seq', 'Factory-Principal', 'Factory-Credential', 'Factory-Policy']);
  assert.deepEqual(dev.trailers.slice(0, 4), [['Factory-Run', runId], ['Factory-Stage', dev.stageId], ['Factory-Role', 'developer'], ['Factory-Contract', contract]]);
  assert.deepEqual(dev.trailers.slice(5), [['Factory-Principal', last.principal], ['Factory-Credential', last.credentialId], ['Factory-Policy', policyHash]]);
});
