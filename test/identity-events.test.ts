import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps, type FactoryDeps } from '../src/agents/deps.ts';
import { runAgent, type AgentInvocation } from '../src/agents/runtime.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { contractFor } from '../src/contracts/roles.ts';
import type { RepoSpec } from '../src/contracts/schemas.ts';
import type { Driver, DriverEvent } from '../src/drivers/types.ts';
import type { IssuedCredential } from '../src/sandbox/credential.ts';
import { agentRepo } from '../src/sandbox/runs.ts';

const T = { timeout: 15_000 };
const STREAM = 'run:idn';

const repo = { id: 'r', name: 'r', path: '/r', testCommand: 'echo hello-from-test; exit 3', sourceGlobs: ['src/**'], testGlobs: ['test/**'] } as unknown as RepoSpec;

const EVENTS: DriverEvent[] = [
  { kind: 'tool_use', tool: 'Read', category: 'read', input: { file_path: 'src/a.ts' } },
  { kind: 'usage', inputTokens: 1, outputTokens: 2, costUsd: 0, model: 'm' },
  { kind: 'text', text: 'thinking' },
  { kind: 'log', level: 'warn', text: 'careful' },
  { kind: 'tool_result', tool: 'Read', isError: true, text: 'boom' },
] as DriverEvent[];

/** POST /run without a credential: the gateway refuses it and reports sandbox.blocked. */
const unauthorised = (port: number) => new Promise<void>((done) => {
  const req = request({ agent: new Agent(), host: '127.0.0.1', port, method: 'POST', path: '/run' }, (res) => { res.resume(); res.on('end', () => done()); });
  req.on('error', () => done());
  req.end('[]');
});

interface Seen { wrappers: (string | undefined)[] }

/** Emits every telemetry-producing event; with a factory-run wrapper it runs `factory-run test` and triggers a block. Reports too many turns, so a tripwire trips. */
function stubDriver(seen: Seen): Driver {
  return {
    name: 'claude-code',
    probe: async () => ({ installed: true, authenticated: true, detail: '' }),
    run: async (req) => {
      const file = join(req.env.PATH!.split(':')[0]!, 'factory-run');
      const wrapper = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
      seen.wrappers.push(wrapper);
      for (const ev of EVENTS) req.onEvent(ev);
      if (wrapper) {
        await req.exec('/bin/sh', ['-c', 'factory-run test'], { cwd: req.cwd, env: req.env, timeoutMs: 8000, maxOutputBytes: 10_000 });
        await unauthorised(Number(/ (\d+) \S+ "\$@"/.exec(wrapper)![1]));
      }
      return { ok: true, rawText: 'done', exitCode: 0, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 9999 } };
    },
  } as Driver;
}

function setup(t: TestContext, opts: { repo: boolean; shell: boolean }) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-identity-'));
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.sandbox.mode = 'none';
  const seen: Seen = { wrappers: [] };
  const deps = createDeps(config, { 'claude-code': stubDriver(seen) });
  deps.config.drivers.default = 'claude-code';
  const issued: IssuedCredential[] = [];
  const original = deps.credentials.issue.bind(deps.credentials);
  deps.credentials.issue = (c) => { const r = original(c); issued.push(r); return r; };
  t.after(() => { deps.ledger.close(); rmSync(base, { recursive: true, force: true }); });
  const inv: AgentInvocation = {
    contract: contractFor('developer', { config, ...(opts.shell ? { repo: agentRepo(repo) } : {}) }),
    stream: STREAM, stageId: 'st_dev', trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }, task: 't', artifacts: {} as never,
    cwd: join(base, 'work'), issuedFor: { runId: 'run_idn' }, ...(opts.repo ? { repo } : {}),
  };
  return { deps, inv, issued, seen };
}

const events = (deps: FactoryDeps) => deps.ledger.stream(STREAM);
const ofType = (deps: FactoryDeps, type: string) => events(deps).filter((e) => e.type === type);
const telemetryNamed = (deps: FactoryDeps, name: string) => ofType(deps, 'agent.telemetry').filter((e) => (e.payload as { name: string }).name === name);
const attrs = (e: LedgerEvent) => (e.payload as { attributes: Record<string, unknown> }).attributes;
const ident = (e: LedgerEvent) => { const p = e.payload as Record<string, unknown>; return { principal: p.principal, credentialId: p.credentialId }; };
const telIdent = (e: LedgerEvent) => ({ principal: attrs(e)['agent.principal'], credentialId: attrs(e)['agent.credential_id'] });
const TELEMETRY = ['tool.call', 'llm.usage', 'agent.thought', 'agent.log', 'tool.error', 'sandbox.blocked'];

test('AC1(a): with a repo and shell commands one credential is issued and factory-run carries its token', T, async (t) => {
  const { deps, inv, issued, seen } = setup(t, { repo: true, shell: true });
  await runAgent(deps, inv);
  assert.equal(issued.length, 1);
  assert.ok(seen.wrappers[0]?.includes(issued[0]!.token));
});

test('AC1(b): with shell commands but no repo one credential is issued and the sandbox gets none', T, async (t) => {
  const { deps, inv, issued, seen } = setup(t, { repo: false, shell: true });
  await runAgent(deps, inv);
  assert.deepEqual({ issued: issued.length, wrappers: seen.wrappers }, { issued: 1, wrappers: [undefined] });
});

test('AC1(c): with a repo but no shell commands one credential is issued and the sandbox gets none', T, async (t) => {
  const { deps, inv, issued, seen } = setup(t, { repo: true, shell: false });
  await runAgent(deps, inv);
  assert.deepEqual({ issued: issued.length, wrappers: seen.wrappers }, { issued: 1, wrappers: [undefined] });
});

test('AC1(d): with neither a repo nor shell commands one credential is issued and the sandbox gets none', T, async (t) => {
  const { deps, inv, issued, seen } = setup(t, { repo: false, shell: false });
  await runAgent(deps, inv);
  assert.deepEqual({ issued: issued.length, wrappers: seen.wrappers }, { issued: 1, wrappers: [undefined] });
});

test('AC2: one identity.issued by factory sits right after contract.issued and before context.provided', T, async (t) => {
  const { deps, inv } = setup(t, { repo: false, shell: false });
  await runAgent(deps, inv);
  const types = events(deps).map((e) => e.type);
  const at = types.indexOf('contract.issued');
  assert.equal(ofType(deps, 'identity.issued').length, 1);
  assert.deepEqual(types.slice(at, at + 3), ['contract.issued', 'identity.issued', 'context.provided']);
  assert.equal(ofType(deps, 'identity.issued')[0]!.actor, 'factory');
});

test('AC2: identity.issued payload is exactly stageId, role, principal, credentialId and claims, with no token', T, async (t) => {
  const { deps, inv, issued } = setup(t, { repo: true, shell: true });
  await runAgent(deps, inv);
  const c = issued[0]!;
  assert.deepEqual(ofType(deps, 'identity.issued')[0]!.payload, { stageId: 'st_dev', role: 'developer', principal: c.principal, credentialId: c.credentialId, claims: c.claims });
});

test('AC3: agent.output, tripwire.tripped and gate.evaluated carry the turn identity and keep their actors', T, async (t) => {
  const { deps, inv, issued } = setup(t, { repo: true, shell: true });
  await runAgent(deps, inv);
  const want = { principal: issued[0]!.principal, credentialId: issued[0]!.credentialId };
  const [output, trip, gate] = ['agent.output', 'tripwire.tripped', 'gate.evaluated'].map((ty) => ofType(deps, ty)[0]!);
  assert.deepEqual([ident(output!), ident(trip!), ident(gate!)], [want, want, want]);
  assert.deepEqual([output!.actor, trip!.actor, gate!.actor], ['agent:developer', 'factory:tripwire', 'factory:gate']);
});

test('AC3: existing agent.output and gate.evaluated fields keep their values', T, async (t) => {
  const { deps, inv } = setup(t, { repo: false, shell: false });
  await runAgent(deps, inv);
  const out = ofType(deps, 'agent.output')[0]!.payload as Record<string, unknown>;
  const gate = ofType(deps, 'gate.evaluated')[0]!.payload as Record<string, unknown>;
  assert.deepEqual({ stageId: out.stageId, role: out.role, driver: out.driver, ok: out.ok, outputKind: out.outputKind }, { stageId: 'st_dev', role: 'developer', driver: 'claude-code', ok: true, outputKind: 'ChangeReport' });
  assert.deepEqual({ stageId: gate.stageId, role: gate.role, gate: gate.gate, passed: gate.passed }, { stageId: 'st_dev', role: 'developer', gate: 'schema', passed: false });
});

test('AC4: every runtime telemetry event carries agent.principal and agent.credential_id, existing attributes intact', T, async (t) => {
  const { deps, inv, issued } = setup(t, { repo: true, shell: true });
  await runAgent(deps, inv);
  const want = { principal: issued[0]!.principal, credentialId: issued[0]!.credentialId };
  const recorded = TELEMETRY.map((n) => telemetryNamed(deps, n)[0]);
  assert.deepEqual(recorded.map((e) => e && telIdent(e)), TELEMETRY.map(() => want));
  assert.deepEqual(recorded.map((e) => [e!.actor, attrs(e!)['agent.role'], attrs(e!)['agent.driver'], attrs(e!)['stage.id']]), TELEMETRY.map(() => ['agent:developer', 'developer', 'claude-code', 'st_dev']));
  assert.deepEqual([attrs(recorded[0]!)['tool.name'], attrs(recorded[2]!).text, attrs(recorded[5]!).target], ['Read', 'thinking', 'factory-run: malformed']);
});

test('AC5: two turns of one stage share a principal, get distinct credentialIds, and each event carries its own turn', T, async (t) => {
  const { deps, inv, issued } = setup(t, { repo: true, shell: true });
  await runAgent(deps, inv);
  await runAgent(deps, inv);
  const ids = ofType(deps, 'identity.issued').map(ident);
  assert.equal(ids.length, 2);
  assert.equal(ids[0]!.principal, ids[1]!.principal);
  assert.notEqual(ids[0]!.credentialId, ids[1]!.credentialId);
  const perTurn = (ty: string) => ofType(deps, ty).map((e) => ident(e).credentialId);
  const both = [issued[0]!.credentialId, issued[1]!.credentialId];
  assert.deepEqual([perTurn('agent.output'), perTurn('tripwire.tripped'), perTurn('gate.evaluated')], [both, both, both]);
  assert.deepEqual(telemetryNamed(deps, 'tool.call').map((e) => telIdent(e).credentialId), both);
});

test('AC6: neither the credential token nor its tag appears anywhere in the ledger', T, async (t) => {
  const { deps, inv, issued } = setup(t, { repo: true, shell: true });
  await runAgent(deps, inv);
  const all = JSON.stringify(events(deps));
  const token = issued[0]!.token;
  assert.ok(ofType(deps, 'identity.issued').length === 1, 'identity is recorded');
  assert.equal(all.includes(token), false);
  assert.equal(all.includes(token.split('.')[2]!), false);
});

test('AC7: tripwire.armed payload keeps exactly its fields, with no identity', T, async (t) => {
  const { deps, inv } = setup(t, { repo: true, shell: true });
  await runAgent(deps, inv);
  assert.deepEqual(Object.keys(ofType(deps, 'tripwire.armed')[0]!.payload).sort(), ['criticalPaths', 'cwd', 'cwdReal', 'grants', 'looseShell', 'protectedPaths', 'role', 'stageId', 'testGlobs', 'track']);
  assert.equal(ofType(deps, 'identity.issued').length, 1, 'identity goes on identity.issued instead');
});
