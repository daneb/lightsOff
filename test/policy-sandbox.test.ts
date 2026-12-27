import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stageClaims } from '../src/agents/runtime.ts';
import { issue } from '../src/contracts/contract.ts';
import { contractFor } from '../src/contracts/roles.ts';
import type { RepoSpec } from '../src/contracts/schemas.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import { CredentialIssuer } from '../src/sandbox/credential.ts';
import { openGateway, type Connection } from '../src/sandbox/gateway.ts';
import { agentRepo, openAgentSandbox, type FactoryRunCall } from '../src/sandbox/runs.ts';
const T = { timeout: 20_000 };
const POLICY_NO = "refused by the factory's policies";
type Variant<C> = [string, ((c: C) => boolean) | undefined, boolean];
const variants = <C>(): Variant<C>[] => [
  ['no callback', undefined, true],
  ['returns true', () => true, true],
  ['returns false', () => false, false],
  ['returns undefined', (() => undefined) as unknown as (c: C) => boolean, false],
  ['throws', () => { throw new Error('callback broke'); }, false],
];
/** Sends raw bytes to the gateway and returns the first line of its answer ('' when it just closes). */
const ask = (port: number, raw: string) => new Promise<string>((done) => {
  let data = '';
  const s = connect(port, '127.0.0.1').setEncoding('utf8').setTimeout(8000, () => s.destroy());
  const end = () => { s.destroy(); done(data.split('\r\n')[0]!); };
  s.on('data', (c: string) => { data += c; if (data.includes('\r\n')) end(); }).on('error', () => {}).on('close', end).write(raw);
});
const CONNECT = (host: string, port: number) => `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`;
const PLAIN = (host: string, port: number) => `GET http://${host}:${port}/ HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`;
async function setup(t: TestContext, onConnect: ((c: Connection) => boolean) | undefined) {
  const server = createServer((_, res) => res.end('hi')).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  const [denied, seen] = [[] as string[], [] as Connection[]];
  const record = onConnect && ((c: Connection) => { seen.push(c); return onConnect(c); });
  const g = await openGateway({ hosts: [`127.0.0.1:${port}`], env: {}, onDenied: (d) => denied.push(d), ...(record ? { onConnect: record } : {}) });
  t.after(() => { g.close(); server.close(); server.closeAllConnections(); });
  return { port, gw: g.port, denied, seen };
}
for (const [kind, raw, ok] of [['CONNECT', CONNECT, 'HTTP/1.1 200 Connection Established'], ['plain HTTP', PLAIN, 'HTTP/1.1 200 OK']] as const) {
  for (const [name, onConnect, passes] of variants<Connection>()) {
    test(`policy gateway, ${kind}: listed answering host, onConnect ${name} -> ${passes ? 'passes' : 'refused'}`, T, async (t) => {
      const s = await setup(t, onConnect);
      const answer = await ask(s.gw, raw('127.0.0.1', s.port));
      assert.deepEqual({ answer, denied: s.denied }, passes ? { answer: ok, denied: [] } : { answer: 'HTTP/1.1 403 Forbidden', denied: [`127.0.0.1:${s.port}`] });
      assert.deepEqual(s.seen, onConnect ? [{ host: '127.0.0.1', port: s.port, allowed: true }] : []);
    });
  }
  test(`policy gateway, ${kind}: an unlisted host is refused even when onConnect returns true`, T, async (t) => {
    const s = await setup(t, () => true);
    const answer = await ask(s.gw, raw('127.0.0.1', s.port + 1));
    assert.deepEqual({ answer, denied: s.denied, seen: s.seen }, { answer: 'HTTP/1.1 403 Forbidden', denied: [`127.0.0.1:${s.port + 1}`], seen: [{ host: '127.0.0.1', port: s.port + 1, allowed: false }] });
  });
}
const repo = { id: 'r', name: 'r', path: '/r', testCommand: 'echo hello-from-test; exit 3', sourceGlobs: ['src/**'], testGlobs: ['test/**'] } as unknown as RepoSpec;
const CONTRACT = issue(contractFor('developer', { config: DEFAULT_CONFIG, repo: agentRepo(repo) }), { runId: 'run_abc', stageId: 'st_dev', workId: 'wk_1' });
async function runLine(t: TestContext, line: string, onCommand: ((c: FactoryRunCall) => boolean) | undefined) {
  const base = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lo-policy-')), '.factory') });
  const config: FactoryConfig = { ...base, sandbox: { ...base.sandbox, mode: 'none' } };
  const [issuer, cwd, seen] = [new CredentialIssuer(), mkdtempSync(join(tmpdir(), 'lo-w-')), [] as FactoryRunCall[]];
  const credential = issuer.issue(stageClaims({ stream: 'run:abc', stageId: 'st_dev', issuedFor: CONTRACT.issuedFor }, CONTRACT, 'mock', false, [], Date.now()));
  const contract = contractFor('developer', { config, repo: agentRepo(repo) });
  const record = onCommand && ((c: FactoryRunCall) => { seen.push(c); return onCommand(c); });
  const sandbox = await openAgentSandbox(config, new MockDriver(0), { contract, cwd, env: process.env, repo, commandTimeoutMs: 5000, credentials: issuer, credential, ...(record ? { onCommand: record } : {}) });
  t.after(() => sandbox.close());
  const r = await sandbox.exec('/bin/sh', ['-c', line], { cwd, env: sandbox.env, timeoutMs: 8000, maxOutputBytes: 10_000 });
  return { ...r, seen };
}
for (const [name, onCommand, runs] of variants<FactoryRunCall>()) {
  test(`policy sandbox: allowed factory-run test, onCommand ${name} -> ${runs ? 'runs' : 'refused by policy'}`, T, async (t) => {
    const r = await runLine(t, 'factory-run test', onCommand);
    assert.deepEqual(r.seen, onCommand ? [{ name: 'test', line: 'factory-run test', allowed: true }] : []);
    if (runs) assert.deepEqual({ code: r.code, ran: r.stdout.includes('hello-from-test') }, { code: 3, ran: true });
    else assert.deepEqual({ ran: r.stdout.includes('hello-from-test'), refused: r.stderr.includes(POLICY_NO), code3: r.code === 3 }, { ran: false, refused: true, code3: false });
  });
  test(`policy sandbox: a line outside the contract, onCommand ${name} -> today's contract answer`, T, async (t) => {
    const r = await runLine(t, "factory-run test 'a b'", onCommand);
    assert.deepEqual({ ran: r.stdout.includes('hello-from-test'), contract: r.stderr.includes('not in your contract. Run only: '), policy: r.stderr.includes(POLICY_NO) }, { ran: false, contract: true, policy: false });
  });
}
