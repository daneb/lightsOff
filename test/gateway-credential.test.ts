import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { runAgent, stageClaims } from '../src/agents/runtime.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { issue } from '../src/contracts/contract.ts';
import { contractFor } from '../src/contracts/roles.ts';
import type { RepoSpec } from '../src/contracts/schemas.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { Driver } from '../src/drivers/types.ts';
import { CredentialIssuer, type IssuedCredential } from '../src/sandbox/credential.ts';
import { openGateway } from '../src/sandbox/gateway.ts';
import { agentRepo, openAgentSandbox } from '../src/sandbox/runs.ts';

const T = { timeout: 10_000 };
const NOW = 1_700_000_000_000;

const repo = { id: 'r', name: 'r', path: '/r', testCommand: 'npm test', sourceGlobs: ['src/**'], testGlobs: ['test/**'] } as unknown as RepoSpec;
const contract = issue(contractFor('developer', { config: DEFAULT_CONFIG, repo: agentRepo(repo) }), { runId: 'run_abc', stageId: 'st_dev', workId: 'wk_1' });
const inv = { stream: 'run:abc', stageId: 'st_dev', issuedFor: contract.issuedFor, track: 'standard', sliceId: 'S1' };

const freshDeps = () => {
  const config = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-gwcred-')), '.factory') });
  return createDeps(config, { mock: new MockDriver(0) });
};

test('createDeps: returns a CredentialIssuer as deps.credentials', T, () => {
  const deps = freshDeps();
  assert.ok(deps.credentials instanceof CredentialIssuer);
});

test('createDeps: deps.credentials verifies a credential it issued', T, () => {
  const deps = freshDeps();
  const cred = deps.credentials.issue(stageClaims(inv, contract, 'mock', false, [], NOW));
  const r = deps.credentials.verify(cred.token, { stageId: 'st_dev', now: NOW + 1 });
  assert.equal(r.ok, true);
});

test('createDeps: credentials from one process-wide issuer are refused by another deps instance', T, () => {
  const a = freshDeps();
  const b = freshDeps();
  const cred = a.credentials.issue(stageClaims(inv, contract, 'mock', false, [], NOW));
  const r = b.credentials.verify(cred.token, { stageId: 'st_dev', now: NOW + 1 });
  assert.deepEqual(r, { ok: false, reason: 'bad-tag' });
});

test('createDeps: deps.credentials stays the same instance for the life of the deps', T, () => {
  const deps = freshDeps();
  assert.equal(deps.credentials, deps.credentials);
  assert.notEqual(deps.credentials, freshDeps().credentials);
});

test('stageClaims: two calls with identical arguments differ only in nonce', T, () => {
  const a = stageClaims(inv, contract, 'mock', false, ['src/x'], NOW);
  const b = stageClaims(inv, contract, 'mock', false, ['src/x'], NOW);
  assert.deepEqual({ ...a, nonce: undefined }, { ...b, nonce: undefined });
});

test('stageClaims: two calls with identical arguments give different non-empty nonces', T, () => {
  const a = stageClaims(inv, contract, 'mock', false, [], NOW);
  const b = stageClaims(inv, contract, 'mock', false, [], NOW);
  assert.equal(typeof a.nonce, 'string');
  assert.ok((a.nonce ?? '').length > 0);
  assert.notEqual(a.nonce, b.nonce);
});

test('stageClaims: credentials issued from two identical calls have different ids and tokens', T, () => {
  const issuer = new CredentialIssuer();
  const a = issuer.issue(stageClaims(inv, contract, 'mock', false, [], NOW));
  const b = issuer.issue(stageClaims(inv, contract, 'mock', false, [], NOW));
  assert.notEqual(a.credentialId, b.credentialId);
  assert.notEqual(a.token, b.token);
});

test('stageClaims: fills the claims from the invocation, contract and arguments', T, () => {
  const c = stageClaims(inv, contract, 'mock', true, ['src/x'], NOW);
  assert.deepEqual({ ...c, nonce: undefined }, {
    runId: 'run_abc', stageId: 'st_dev', workId: 'wk_1', role: 'developer', driver: 'mock', looseShell: true,
    contractId: contract.contractId, contractHash: contract.hash, track: 'standard', sliceId: 'S1', grants: ['src/x'],
    nonce: undefined, issuedAt: NOW, expiresAt: NOW + contract.budgets.timeoutMs + 60_000,
  });
});

test('stageClaims: without issuedFor.runId the runId is the stream name with unsafe characters replaced', T, () => {
  const c = stageClaims({ stream: 'run:a/b c', stageId: 'st_dev', issuedFor: {} }, contract, 'mock', false, [], NOW);
  assert.equal(c.runId, 'run_a_b_c');
  assert.equal(c.workId, '');
  assert.equal(c.track, '');
});

const credFor = (issuer: CredentialIssuer, stageId: string, now = Date.now()) => issuer.issue(stageClaims({ ...inv, stageId }, contract, 'mock', false, [], now));

const post = (port: number, token?: string) => new Promise<{ status: number; body: string }>((done, fail) => {
  const req = request({ agent: new Agent(), host: '127.0.0.1', port, method: 'POST', path: '/run', headers: token === undefined ? {} : { authorization: `Bearer ${token}` } }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (d: string) => { body += d; }).on('end', () => done({ status: res.statusCode ?? 0, body }));
  });
  req.on('error', fail);
  req.end(JSON.stringify(['test']));
});

async function gateway(t: TestContext, issuer: CredentialIssuer, stageId: string, cred: IssuedCredential) {
  const ran: string[][] = [];
  const denied: string[] = [];
  const nows: number[] = [];
  const gw = await openGateway({
    hosts: [],
    onDenied: (target) => denied.push(target),
    run: {
      verify: (token, o) => { nows.push(o.now); return issuer.verify(token, o); },
      stageId, credentialId: cred.credentialId,
      handle: async (argv, res) => { ran.push(argv); res.writeHead(200).end('ran'); },
    },
  });
  t.after(() => gw.close());
  return { port: gw.port, ran, denied, nows };
}

test('gateway: the credential it was opened with runs the command', T, async (t) => {
  const issuer = new CredentialIssuer();
  const cred = credFor(issuer, 'st_dev');
  const g = await gateway(t, issuer, 'st_dev', cred);
  const r = await post(g.port, cred.token);
  assert.deepEqual({ status: r.status, body: r.body, ran: g.ran, denied: g.denied }, { status: 200, body: 'ran', ran: [['test']], denied: [] });
});

const expired = (i: CredentialIssuer) => i.issue({ ...stageClaims(inv, contract, 'mock', false, [], NOW), issuedAt: Date.now() - 10_000, expiresAt: Date.now() - 5_000 });
const denials: [string, (i: CredentialIssuer) => IssuedCredential, (c: IssuedCredential, i: CredentialIssuer) => string | undefined, string][] = [
  ['no Authorization header is refused as malformed', (i) => credFor(i, 'st_dev'), () => undefined, 'malformed'],
  ['a random token is refused as malformed and never recorded', (i) => credFor(i, 'st_dev'), () => 'a3f9c0d1e2b4a5968778695a4b3c2d1e0f9a8b7c6d5e4f30', 'malformed'],
  ['a credential with an altered body is refused as bad-tag and never recorded', (i) => credFor(i, 'st_dev'), (c) => c.token.replace(/^([^.]*\.[^.]*)/, '$1x'), 'bad-tag'],
  ['a credential with an altered tag is refused as bad-tag', (i) => credFor(i, 'st_dev'), (c) => c.token.slice(0, -1) + (c.token.endsWith('A') ? 'B' : 'A'), 'bad-tag'],
  ['an expired credential for the stage is refused as expired', expired, (c) => c.token, 'expired'],
  ['a valid credential from an earlier turn of the same stage is refused as wrong-credential', (i) => credFor(i, 'st_dev'), (_c, i) => credFor(i, 'st_dev').token, 'wrong-credential'],
];
for (const [name, open, token, reason] of denials) {
  test(`gateway: ${name}`, T, async (t) => {
    const issuer = new CredentialIssuer();
    const cred = open(issuer);
    const g = await gateway(t, issuer, 'st_dev', cred);
    const r = await post(g.port, token(cred, issuer));
    assert.deepEqual({ status: r.status, body: r.body, ran: g.ran, denied: g.denied }, { status: 403, body: 'not allowed', ran: [], denied: [`factory-run: ${reason}`] });
  });
}

test('gateway: two stages open at once each refuse the other stage credential as wrong-stage and accept their own', T, async (t) => {
  const issuer = new CredentialIssuer();
  const a = credFor(issuer, 'st_a');
  const b = credFor(issuer, 'st_b');
  const ga = await gateway(t, issuer, 'st_a', a);
  const gb = await gateway(t, issuer, 'st_b', b);
  const crossed = [await post(ga.port, b.token), await post(gb.port, a.token)];
  assert.deepEqual(crossed, [{ status: 403, body: 'not allowed' }, { status: 403, body: 'not allowed' }]);
  assert.deepEqual([ga.denied, gb.denied, ga.ran, gb.ran], [['factory-run: wrong-stage'], ['factory-run: wrong-stage'], [], []]);
  const own = [await post(ga.port, a.token), await post(gb.port, b.token)];
  assert.deepEqual(own.map((r) => r.status), [200, 200]);
});

test('gateway: verify gets the time of each request, so a credential that expires while open is refused', T, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const issuer = new CredentialIssuer();
  const cred = credFor(issuer, 'st_dev', NOW);
  const g = await gateway(t, issuer, 'st_dev', cred);
  const before = await post(g.port, cred.token);
  t.mock.timers.tick(cred.claims.expiresAt - NOW + 1);
  const after = await post(g.port, cred.token);
  assert.deepEqual([before.status, after.status, after.body], [200, 403, 'not allowed']);
  assert.deepEqual(g.denied, ['factory-run: expired']);
  assert.deepEqual(g.nows, [NOW, cred.claims.expiresAt + 1]);
});

test('gateway and runs: no random token or token string comparison is left', T, () => {
  const src = (f: string) => readFileSync(join(import.meta.dirname, '..', 'src', 'sandbox', f), 'utf8');
  assert.doesNotMatch(src('gateway.ts'), /timingSafeEqual|run\.token/);
  assert.doesNotMatch(src('runs.ts'), /randomBytes/);
});

const echoRepo = { ...repo, testCommand: 'echo hello-from-test; exit 3' } as RepoSpec;
const offConfig = (): FactoryConfig => {
  const config = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-gwcred-')), '.factory') });
  config.sandbox.mode = 'none';
  return config;
};
const devContract = (config: FactoryConfig) => contractFor('developer', { config, repo: agentRepo(echoRepo) });

test('openAgentSandbox: with commands and a repo but no credentials it throws', T, async () => {
  const config = offConfig();
  const opened = openAgentSandbox(config, new MockDriver(0), { contract: devContract(config), cwd: mkdtempSync(join(tmpdir(), 'lo-w-')), env: process.env, repo: echoRepo, commandTimeoutMs: 5000 });
  await assert.rejects(opened.then((s) => s.close()));
});

test('openAgentSandbox: with commands and a repo but no credential it throws', T, async () => {
  const config = offConfig();
  const opened = openAgentSandbox(config, new MockDriver(0), { contract: devContract(config), cwd: mkdtempSync(join(tmpdir(), 'lo-w-')), env: process.env, repo: echoRepo, commandTimeoutMs: 5000, credentials: new CredentialIssuer() });
  await assert.rejects(opened.then((s) => s.close()));
});

test('openAgentSandbox: without a repo it works with no credential, as before', T, async () => {
  const config = offConfig();
  const sandbox = await openAgentSandbox(config, new MockDriver(0), { contract: devContract(config), cwd: mkdtempSync(join(tmpdir(), 'lo-w-')), env: process.env, commandTimeoutMs: 5000 });
  sandbox.close();
});

test('openAgentSandbox: factory-run test runs with the credential token and returns output and exit status', T, async (t) => {
  const config = offConfig();
  const issuer = new CredentialIssuer();
  const cred = credFor(issuer, 'st_dev');
  const cwd = mkdtempSync(join(tmpdir(), 'lo-w-'));
  const sandbox = await openAgentSandbox(config, new MockDriver(0), { contract: devContract(config), cwd, env: process.env, repo: echoRepo, commandTimeoutMs: 5000, credentials: issuer, credential: cred });
  t.after(() => sandbox.close());
  const wrapper = readFileSync(join(sandbox.env.PATH!.split(':')[0]!, 'factory-run'), 'utf8');
  const r = await sandbox.exec('/bin/sh', ['-c', 'factory-run test'], { cwd, env: sandbox.env, timeoutMs: 8000, maxOutputBytes: 10_000 });
  assert.match(wrapper, new RegExp(` \\d+ ${cred.token.replaceAll('.', '\\.')} "\\$@"`));
  assert.deepEqual({ out: r.stdout.trim(), code: r.code }, { out: 'hello-from-test', code: 3 });
});

test('runAgent: issues exactly one credential per turn with the specified claims and hands its token to factory-run', T, async () => {
  const config = offConfig();
  const wrappers: string[] = [];
  const driver = {
    name: 'claude-code',
    probe: async () => ({ installed: true, authenticated: true, detail: '' }),
    run: async (req) => {
      wrappers.push(readFileSync(join(req.env.PATH!.split(':')[0]!, 'factory-run'), 'utf8'));
      return { ok: true, rawText: 'done', exitCode: 0, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } };
    },
  } as Driver;
  const deps = createDeps(config, { 'claude-code': driver });
  deps.config.drivers.default = 'claude-code';
  const issued: IssuedCredential[] = [];
  const original = deps.credentials.issue.bind(deps.credentials);
  deps.credentials.issue = (c) => { const r = original(c); issued.push(r); return r; };
  const before = Date.now();
  const out = await runAgent(deps, {
    contract: devContract(config), stream: 'run:abc/1.x', stageId: 'st_dev', trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) },
    task: 't', artifacts: {} as never, cwd: mkdtempSync(join(tmpdir(), 'lo-w-')), repo: echoRepo, issuedFor: {}, grants: ['src/x'], sliceId: 'S1',
  });
  deps.ledger.close();
  assert.equal(issued.length, 1);
  const c = issued[0]!.claims;
  assert.ok(c.issuedAt >= before && c.issuedAt <= Date.now());
  assert.equal(typeof c.nonce, 'string');
  assert.deepEqual({ ...c, nonce: undefined, issuedAt: 0, expiresAt: c.expiresAt - c.issuedAt }, {
    runId: 'run_abc_1_x', stageId: 'st_dev', workId: '', role: 'developer', driver: 'claude-code', looseShell: false,
    contractId: out.contract.contractId, contractHash: out.contract.hash, track: '', sliceId: 'S1', grants: ['src/x'],
    nonce: undefined, issuedAt: 0, expiresAt: out.contract.budgets.timeoutMs + 60_000, policyHash: deps.policies.hash,
  });
  assert.ok(wrappers[0]!.includes(issued[0]!.token));
});
