import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stageClaims } from '../src/agents/runtime.ts';
import type { Shadow } from '../src/agents/shadow.ts';
import { issue } from '../src/contracts/contract.ts';
import { contractFor } from '../src/contracts/roles.ts';
import type { RepoSpec } from '../src/contracts/schemas.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import { decide } from '../src/safety/policy/evaluate.ts';
import { loadPolicies } from '../src/safety/policy/load.ts';
import { agentPrincipal, buildRequest, commandResource, factoryPrincipal, hostResource, type PolicyRequest } from '../src/safety/policy/request.ts';
import { judgeShellLine } from '../src/safety/tripwires.ts';
import { CredentialIssuer } from '../src/sandbox/credential.ts';
import { openGateway, type Connection } from '../src/sandbox/gateway.ts';
import { agentRepo, openAgentSandbox, type FactoryRunCall } from '../src/sandbox/runs.ts';
const T = { timeout: 20_000 };
// Loaded per test, so the gateway and sandbox tests fail on their own while the module is missing.
const load = () => import('../src/agents/shadow-network.ts');
const HOSTS = ['ok.invalid:8080'];
const POLICIES = loadPolicies();
const AGENT = { runId: 'run_abc', stageId: 'st_dev', role: 'developer' as const, driver: 'mock', looseShell: false };
const repo = { id: 'r', name: 'r', path: '/r', testCommand: 'echo hello-from-test; exit 3', sourceGlobs: ['src/**'], testGlobs: ['test/**'] } as unknown as RepoSpec;
const CONTRACT = issue(contractFor('developer', { config: DEFAULT_CONFIG, repo: agentRepo(repo) }), { runId: 'run_abc', stageId: 'st_dev', workId: 'wk_1' });
/** Sends raw bytes to the gateway and returns the first line of its answer ('' when it just closes). */
const ask = (port: number, raw: string) => new Promise<string>((done) => {
  let data = '';
  const s = connect(port, '127.0.0.1').setEncoding('utf8').setTimeout(8000, () => s.destroy());
  s.on('data', (c: string) => { data += c; }).on('error', () => {}).on('close', () => done(data.split('\r\n')[0]!)).write(raw);
});
const CONNECT = (host: string, port: number) => `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`;
const PLAIN = (host: string, port: number) => `GET http://${host}:${port}/ HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`;
async function gw(t: TestContext, onConnect?: (c: Connection) => boolean) {
  const denied: string[] = [];
  const g = await openGateway({ hosts: HOSTS, env: {}, onDenied: (d) => denied.push(d), ...(onConnect ? { onConnect } : {}) });
  t.after(() => g.close()); return { port: g.port, denied };
}
const targets: [string, string, number, boolean][] = [
  ['listed host on its listed port (control) is allowed', 'ok.invalid', 8080, true],
  ['another host is refused', 'other.invalid', 8080, false],
  ['listed host on another port is refused', 'ok.invalid', 9090, false],
];
for (const [kind, raw] of [['CONNECT', CONNECT], ['plain HTTP', PLAIN]] as const) {
  for (const [name, host, port, allowed] of targets) {
    test(`gateway onConnect, ${kind}: ${name}, reported once, same answer with a yes or no callback; a throwing one refuses`, T, async (t) => {
      const seen: Connection[] = [];
      const observed = await gw(t, (c) => { seen.push(c); return true; });
      const control = await gw(t);
      const throwing = await gw(t, () => { throw new Error('observer broke'); });
      const answers = [await ask(observed.port, raw(host, port)), await ask(control.port, raw(host, port)), await ask(throwing.port, raw(host, port))];
      assert.deepEqual(seen, [{ host, port, allowed }]);
      assert.deepEqual([answers[1], observed.denied], [answers[0], control.denied]);
      if (allowed) assert.deepEqual([answers[2], throwing.denied], ['HTTP/1.1 403 Forbidden', [`${host}:${port}`]]);
      else assert.deepEqual([answers[2], throwing.denied], [answers[0], control.denied]);
    });
  }
}
const unchecked: [string, string, string, string[], number][] = [
  ['malformed CONNECT target', 'CONNECT nohost HTTP/1.1\r\n\r\n', 'HTTP/1.1 403 Forbidden', ['nohost'], 0],
  ['malformed plain-HTTP URL', 'GET /nope HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n', 'HTTP/1.1 404 Not Found', [], 0],
  ['non-http: proxy URL', 'GET ftp://ok.invalid:8080/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n', 'HTTP/1.1 403 Forbidden', ['ok.invalid:8080'], 0],
  ['well-formed CONNECT to a listed host (control)', CONNECT('ok.invalid', 8080), '', [], 1],
];
for (const [name, raw, answer, denied, calls] of unchecked) {
  test(`gateway onConnect: ${name} is reported ${calls} time(s), refused as today`, T, async (t) => {
    const seen: Connection[] = [];
    const g = await gw(t, (c) => { seen.push(c); return true; });
    assert.equal(await ask(g.port, raw), answer);
    assert.deepEqual({ calls: seen.length, denied: g.denied }, { calls, denied });
  });
}
const shadow = (over: Partial<Shadow> = {}) => {
  const events: [string, Record<string, unknown>][] = [], puts: string[] = [];
  return { s: { policies: POLICIES, blobs: { put: (b) => { puts.push(String(b)); return `h${puts.length}`; } }, record: (type, payload) => events.push([type, payload]), ...over } as Shadow, events, puts };
};
const allows = (r: PolicyRequest) => decide(POLICIES.policies, r).decision === 'allow';
const agentConnect = (host: string, port: number) => buildRequest(agentPrincipal(AGENT), 'connect', hostResource(host, port, { driver: HOSTS, registries: [] }), {});
const installConnect = (host: string, port: number) => buildRequest(factoryPrincipal('install'), 'connect', hostResource(host, port, { driver: [], registries: HOSTS }), {});
const judged: [string, 'agent' | 'install', string, number, boolean][] = [
  ['agent, listed host, agreeing (control)', 'agent', 'ok.invalid', 8080, false],
  ['agent, listed host, disagreeing', 'agent', 'ok.invalid', 8080, true],
  ['agent, unlisted host, disagreeing', 'agent', 'other.invalid', 443, true],
  ['install, listed host, agreeing (control)', 'install', 'ok.invalid', 8080, false],
  ['install, listed host, disagreeing', 'install', 'ok.invalid', 8080, true],
  ['install, unlisted host, disagreeing', 'install', 'other.invalid', 443, true],
];
for (const [name, who, host, port, flip] of judged) {
  test(`shadowConnections: ${name}`, T, async () => {
    const { s, events, puts } = shadow();
    const request = who === 'agent' ? agentConnect(host, port) : installConnect(host, port);
    const policy = allows(request);
    const observe = (await load()).shadowConnections(s, who === 'agent' ? { agent: AGENT } : { install: { stageId: 'st_inst' } });
    observe({ host, port, allowed: flip ? !policy : policy }, HOSTS);
    assert.deepEqual(events.map(([type]) => type), flip ? ['policy.decided', 'policy.mismatch'] : ['policy.decided']);
    assert.equal(puts[0], JSON.stringify(request));
    assert.deepEqual([events[0]![1].check, events[0]![1].stageId, events[0]![1].role], who === 'agent' ? ['connect', 'st_dev', 'developer'] : ['connect', 'st_inst', undefined]);
    if (flip) assert.deepEqual([events[1]![1].today, events[1]![1].policy], [{ allow: !policy }, { allow: policy }]);
  });
}
const lines: [string, 'test', string, boolean][] = [
  ['an allowed line, agreeing (control)', 'test', 'factory-run test', false],
  ['an allowed line, disagreeing', 'test', 'factory-run test', true],
  ['a refused line, disagreeing', 'test', "factory-run test 'a b'", true],
];
for (const [name, cmd, line, flip] of lines) {
  test(`shadowCommands: ${name}`, T, async () => {
    const { s, events, puts } = shadow();
    const request = buildRequest(agentPrincipal(AGENT), 'run', commandResource(cmd), { shell: { verdict: judgeShellLine(line, CONTRACT), escape: false } });
    const policy = allows(request);
    (await load()).shadowCommands(s, AGENT, CONTRACT)({ name: cmd, line, allowed: flip ? !policy : policy });
    assert.deepEqual(events.map(([type]) => type), flip ? ['policy.decided', 'policy.mismatch'] : ['policy.decided']);
    assert.equal(puts[0], JSON.stringify(request));
    assert.deepEqual(Object.keys(events[0]![1]).sort(), ['action', 'check', 'decision', 'errors', 'policies', 'policyHash', 'principal', 'requestHash', 'resource', 'role', 'stageId']);
    assert.deepEqual([events[0]![1].check, events[0]![1].stageId, events[0]![1].role], ['run', 'st_dev', 'developer']);
    if (flip) assert.deepEqual([events[1]![1].today, events[1]![1].policy], [{ allow: !policy }, { allow: policy }]);
  });
}
const decided = (events: [string, unknown][]) => events.filter(([type]) => type === 'policy.decided').length;
const many = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ host: `h${i + from}.invalid`, port: 443, allowed: false }));
test('shadowConnections: a repeat in any letter case records nothing more; another result is a new target', T, async () => {
  const { s, events } = shadow();
  const observe = (await load()).shadowConnections(s, { agent: AGENT });
  [{ host: 'Ok.invalid', port: 8080, allowed: true }, { host: 'OK.INVALID', port: 8080, allowed: true }, { host: 'ok.invalid', port: 8080, allowed: false }].forEach((c) => observe(c, HOSTS));
  assert.equal(decided(events), 2);
});
test('shadowConnections: only 50 different targets per observer; a second observer has its own cap', T, async () => {
  const [{ shadowConnections }, { s, events }] = [await load(), shadow()];
  const first = shadowConnections(s, { agent: AGENT });
  many(51).forEach((c) => first(c, HOSTS));
  assert.equal(decided(events), 50);
  shadowConnections(s, { agent: AGENT })(many(1, 50)[0]!, HOSTS);
  assert.equal(decided(events), 51);
});
test('shadowConnections: a host over 253 characters records nothing; a normal host (control) is recorded', T, async () => {
  const { s, events } = shadow();
  const observe = (await load()).shadowConnections(s, { install: { stageId: 'st_inst' } });
  observe({ host: `${'a'.repeat(250)}.invalid`, port: 443, allowed: false }, HOSTS);
  assert.equal(events.length, 0);
  observe({ host: 'b.invalid', port: 443, allowed: false }, HOSTS);
  assert.equal(decided(events), 1);
});
test('shadowCommands: neither skips repeats nor caps', T, async () => {
  const { s, events } = shadow();
  const observe = (await load()).shadowCommands(s, AGENT, CONTRACT);
  Array.from({ length: 52 }, () => observe({ name: 'test', line: 'factory-run test', allowed: true }));
  assert.equal(decided(events), 52);
});
test('observers never throw: failing blobs or policies give a mismatch with policy: null', T, async () => {
  const { shadowCommands, shadowConnections } = await load();
  const [broken, noPolicies] = [shadow({ blobs: { put: () => { throw new Error('disk full'); } } }), shadow({ policies: undefined as never })];
  shadowConnections(broken.s, { agent: AGENT })({ host: 'ok.invalid', port: 8080, allowed: true }, HOSTS);
  shadowCommands(noPolicies.s, AGENT, CONTRACT)({ name: 'test', line: 'factory-run test', allowed: true });
  assert.deepEqual([...broken.events, ...noPolicies.events].map(([type, p]) => [type, p.policy]), [['policy.mismatch', null], ['policy.mismatch', null]]);
});
const offConfig = (): FactoryConfig => {
  const config = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lo-shadow-')), '.factory') });
  return { ...config, sandbox: { ...config.sandbox, mode: 'none' } };
};
const runs: [string, string, boolean, FactoryRunCall[]][] = [
  ['an allowed call (control) is reported allowed', 'factory-run test', true, [{ name: 'test', line: 'factory-run test', allowed: true }]],
  ['a refused call is reported refused with the quoted line', "factory-run test 'a b'", true, [{ name: 'test', line: "factory-run test 'a b'", allowed: false }]],
  ['an unknown command name is not reported', 'factory-run bogus', true, []],
  ['a newline in an argument is not reported', `factory-run test "$(printf 'a\\nb')"`, true, []],
  ['a wrong credential is not reported', 'factory-run test', false, []],
];
for (const [name, line, rightCredential, calls] of runs) {
  test(`openAgentSandbox onCommand: ${name}`, T, async (t) => {
    const [config, issuer, seen, cwd] = [offConfig(), new CredentialIssuer(), [] as FactoryRunCall[], mkdtempSync(join(tmpdir(), 'lo-w-'))];
    const cred = (rightCredential ? issuer : new CredentialIssuer()).issue(stageClaims({ stream: 'run:abc', stageId: 'st_dev', issuedFor: CONTRACT.issuedFor }, CONTRACT, 'mock', false, [], Date.now()));
    const contract = contractFor('developer', { config, repo: agentRepo(repo) });
    const run = async (onCommand?: (c: FactoryRunCall) => boolean) => {
      const sandbox = await openAgentSandbox(config, new MockDriver(0), { contract, cwd, env: process.env, repo, commandTimeoutMs: 5000, credentials: issuer, credential: cred, ...(onCommand ? { onCommand } : {}) });
      t.after(() => sandbox.close());
      const r = await sandbox.exec('/bin/sh', ['-c', line], { cwd, env: sandbox.env, timeoutMs: 8000, maxOutputBytes: 10_000 });
      return { out: r.stdout, code: r.code };
    };
    const [observed, control] = [await run((c) => { seen.push(c); return true; }), await run()];
    assert.deepEqual(seen, calls);
    assert.deepEqual(observed, control);
  });
}
test('runtime and pipeline wire the shadow observers', T, () => {
  const src = (f: string) => readFileSync(join(import.meta.dirname, '..', 'src', 'agents', f), 'utf8');
  assert.match(src('runtime.ts'), /shadowConnections\([^;]*\{\s*agent[^;]*onConnect|onConnect[^;]*shadowConnections\([^;]*\{\s*agent/s);
  assert.match(src('runtime.ts'), /onCommand[^;]*shadowCommands\(|shadowCommands\([^;]*onCommand/s);
  assert.match(src('pipeline.ts'), /onConnect[^;]*shadowConnections\([^;]*install|shadowConnections\([^;]*install[^;]*onConnect/s);
});
