import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import { buildApp } from '../src/server/main.ts';

const T = { timeout: 10_000 };

type Call = { status: number; body: any };

function send(port: number, host: string, method: string, path: string, headers: Record<string, string> = {}): Promise<Call> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host, 'content-type': 'application/json', ...headers }, timeout: 5_000 }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : null }));
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : '{}');
  });
}

async function withServer(accept: (id: string) => { runId: string }, fn: (call: (path: string, headers?: Record<string, string>) => Promise<Call>, token: string, calls: string[]) => Promise<void>) {
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-accept-')), '.factory') });
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  factory.boot();
  const calls: string[] = [];
  factory.acceptPackages = (id: string) => { calls.push(id); return accept(id); };
  const server = buildApp(factory, config);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const host = `127.0.0.1:${config.server.port}`;
  try {
    const { body } = await send(port, host, 'GET', '/api/session');
    await fn((path, headers) => send(port, host, 'POST', path, headers), body.token, calls);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test('AC2: POST /api/runs/:id/accept-packages calls acceptPackages with the id and returns the new runId', T, async () => {
  await withServer(() => ({ runId: 'run_new' }), async (post, token, calls) => {
    const res = await post('/api/runs/run_old/accept-packages', { 'x-factory-token': token });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { runId: 'run_new' });
    assert.deepEqual(calls, ['run_old']);
  });
});

test('AC3: POST /api/runs/:id/accept-packages without a token is rejected with 403 and does not accept', T, async () => {
  await withServer(() => ({ runId: 'run_new' }), async (post, _token, calls) => {
    const res = await post('/api/runs/run_old/accept-packages');
    assert.equal(res.status, 403);
    assert.deepEqual(calls, []);
  });
});

test('AC4: an acceptPackages error with status 409 maps to 409 with the error message', T, async () => {
  await withServer(() => { throw Object.assign(new Error('packages already accepted'), { status: 409 }); }, async (post, token) => {
    const res = await post('/api/runs/run_old/accept-packages', { 'x-factory-token': token });
    assert.equal(res.status, 409);
    assert.match(JSON.stringify(res.body), /packages already accepted/);
  });
});
