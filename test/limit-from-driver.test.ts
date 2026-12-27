import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { runAgent, type AgentInvocation } from '../src/agents/runtime.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { Driver, DriverRequest, DriverResult } from '../src/drivers/types.ts';
import { loadPolicies, type PolicySet } from '../src/safety/policy/load.ts';
import { parsePolicies } from '../src/safety/policy/parse.ts';

const T = { timeout: 60_000 };
const FILE = "src/You've hit your usage limit.js";
const policies = (): PolicySet => ({ ...loadPolicies(), policies: [...loadPolicies().policies, ...parsePolicies(`@id("x.z") forbid (principal in Role::"developer", action == Action::"change", resource == File::"${FILE}");`, 'x.cedar')] });

/** Its developer writes FILE; its spec writer's first call answers `specError` when one is given. */
class Writer extends MockDriver {
  #specCalls = 0;
  #specError?: string;
  constructor(specError?: string) { super(0); this.#specError = specError; }
  override async run(req: DriverRequest): Promise<DriverResult> {
    if (req.contract.role === 'spec-writer' && this.#specError && ++this.#specCalls === 1) {
      return { ok: false, error: this.#specError, rawText: '', exitCode: 1, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } };
    }
    if (req.contract.role === 'developer') { mkdirSync(join(req.cwd, 'src'), { recursive: true }); writeFileSync(join(req.cwd, FILE), 'x\n'); }
    return super.run(req);
  }
}

type Ev = { type: string; payload: Record<string, unknown> };

async function run(specError?: string) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-limit-')), dir = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), dir], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const f = new Factory(createDeps(config, { mock: new Writer(specError) }));
  f.boot(); f.startSetup();
  for (const a of ['mock', dir, 'Stay local only, no push and no pr', 'defaults are fine']) await f.setupAnswer(a);
  f.deps.policies = policies();
  const id = await f.submitWork({ title: 'slugify', request: 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nNon-goals: transliteration. Constraint: no new dependencies.', mode: 'request' });
  const until = Date.now() + 40_000;
  const settled = () => ['failed', 'waiting-quota', 'done'].includes(String(f.projector.state.works[id]?.status));
  while (!settled() && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  const status = f.projector.state.works[id]?.status;
  const hold = f.quotaHold;
  const runId = f.projector.state.works[id]!.runIds[0]!;
  const events = [...f.deps.ledger.stream(runStream(runId))] as unknown as Ev[];
  f.releaseQuotaHold();
  await f.idle(30_000);
  f.deps.ledger.close();
  return { status, hold, events, failed: events.find((e) => e.type === 'run.failed')?.payload, has: (type: string) => events.some((e) => e.type === type) };
}

test('AC1: a refused file whose name contains the limit phrase fails the work without holding the queue', T, async () => {
  const r = await run();
  assert.equal(r.status, 'failed');
  assert.equal(r.failed?.usageLimit, null);
  assert.match(String(r.failed?.error), /usage limit/);
  assert.equal(r.hold, null);
  assert.equal(r.has('audit.report'), true);
});

test('AC2: a driver usage-limit error holds the queue and skips the audit', T, async () => {
  const r = await run("You've hit your usage limit · resets 3am");
  assert.notEqual(r.hold, null);
  assert.ok((r.failed?.usageLimit as { resetAt?: string } | null)?.resetAt);
  assert.equal(r.has('audit.skipped'), true);
  assert.equal(r.has('audit.report'), false);
});

test('AC3: a driver error that is not a usage limit fails the work without holding the queue', T, async () => {
  const r = await run('no structured output');
  assert.equal(r.status, 'failed');
  assert.equal(r.failed?.usageLimit, null);
  assert.equal(r.hold, null);
});

const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 };
async function outcome(result: DriverResult) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-limit-out-'));
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.sandbox.mode = 'none';
  const stub = { name: 'claude-code', probe: async () => ({ installed: true, authenticated: true, detail: '' }), run: async () => result } as Driver;
  const deps = createDeps(config, { 'claude-code': stub });
  deps.config.drivers.default = 'claude-code';
  const inv: AgentInvocation = { contract: contractFor('reviewer', { config }), stream: 'run:lim', stageId: 'st_lim', trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }, task: 't', artifacts: {} as never, cwd: join(base, 'work'), issuedFor: { runId: 'run_lim' } };
  try { return await runAgent(deps, inv); } finally { deps.ledger.close(); }
}

test('AC4: a driver that fails with an error puts that error in driverError', T, async () => {
  const out = await outcome({ ok: false, error: "You've hit your usage limit", rawText: '', exitCode: 1, usage });
  assert.equal(out.driverError, "You've hit your usage limit");
});

test('AC4: a driver that succeeds leaves no driverError key on the outcome', T, async () => {
  const out = await outcome({ ok: true, rawText: 'done', exitCode: 0, usage });
  assert.equal(Object.hasOwn(out, 'driverError'), false);
});

test('AC4: a driver that fails without an error string leaves no driverError key on the outcome', T, async () => {
  const out = await outcome({ ok: false, rawText: '', exitCode: 1, usage });
  assert.equal(Object.hasOwn(out, 'driverError'), false);
});
