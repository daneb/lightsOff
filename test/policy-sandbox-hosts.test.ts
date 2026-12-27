import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contractFor } from '../src/contracts/roles.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import { openAgentSandbox, runRepoCommand, type OnConnect } from '../src/sandbox/runs.ts';
import { sandboxState } from '../src/sandbox/sandbox.ts';

const state = await sandboxState(DEFAULT_CONFIG);
// Inside a factory sandbox (the factory working on itself) macOS can't start another one to test.
const T = { skip: state.ok && state.kind === 'inherited' && 'already inside a factory sandbox', timeout: 20_000 };

/** A server outside the sandbox, a worktree with a script that asks it for a page, and the answer to give for it. */
async function world(t: TestContext, answer: boolean) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lightsoff-hosts-'))), dir = join(base, 'work');
  let hits = 0;
  const server = createServer((_, res) => { hits++; res.end('hi'); }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => { server.close(); server.closeAllConnections(); rmSync(base, { recursive: true, force: true }); });
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  mkdirSync(dir);
  writeFileSync(join(dir, 'ask.mjs'), `const r = await fetch('http://${host}/').catch((e) => ({ status: 'failed ' + e })); console.log('STATUS', r.status);`);
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  const asked: string[] = [];
  const onConnect: OnConnect = (c, hosts) => { asked.push(`${c.host}:${c.port} ${c.allowed} ${hosts.includes(host)}`); return answer; };
  return { dir, host, config, onConnect, seen: () => ({ hits, asked }) };
}

for (const answer of [true, false]) {
  const want = (host: string) => ({ hits: answer ? 1 : 0, asked: [`${host} true true`] });
  const status = answer ? /STATUS 200/ : /STATUS (403|failed)/;
  test(`an install in the sandbox ${answer ? 'reaches' : 'cannot reach'} a listed host when the callback says ${answer}`, T, async (t) => {
    const w = await world(t, answer);
    w.config.sandbox.installHosts = [w.host];
    const r = await runRepoCommand(w.config, { id: 'r', testCommand: 'true' }, 'install', 'node ask.mjs', { cwd: w.dir, onConnect: w.onConnect });
    assert.match(r.stdout, status, r.stderr);
    assert.deepEqual(w.seen(), want(w.host));
  });
  test(`an agent in the sandbox ${answer ? 'reaches' : 'cannot reach'} a listed host when the callback says ${answer}`, T, async (t) => {
    const w = await world(t, answer);
    const driver = Object.assign(new MockDriver(0), { access: () => ({ bin: 'node', hosts: [w.host], env: {}, read: [], write: [] }) });
    const sandbox = await openAgentSandbox(w.config, driver, { contract: contractFor('developer', { config: w.config }), cwd: w.dir, env: process.env, commandTimeoutMs: 5000, onConnect: w.onConnect });
    t.after(() => sandbox.close());
    const r = await sandbox.exec('node', ['ask.mjs'], { cwd: w.dir, env: sandbox.env, timeoutMs: 8000, maxOutputBytes: 10_000 });
    assert.match(r.stdout, status, r.stderr);
    assert.deepEqual(w.seen(), want(w.host));
  });
}
