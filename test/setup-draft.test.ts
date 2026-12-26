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
import { currentDraft, editDraft, emptyDraft, SetupInputError } from '../src/agents/analyst.ts';
import { EnvironmentManifest } from '../src/contracts/schemas.ts';

const T = { timeout: 10_000 };
const PREFIX = 'the draft is not a complete environment manifest: ';

type Call = { status: number; body: any };
type Post = (body: unknown) => Promise<Call>;

function send(port: number, host: string, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Call> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host, 'content-type': 'application/json', ...headers }, timeout: 5_000 }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : null }));
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : JSON.stringify(body));
  });
}

function makeFactory() {
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-draft-')), '.factory') });
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  factory.boot();
  return { config, factory };
}

async function withServer(fn: (post: Post, factory: Factory) => Promise<void>) {
  const { config, factory } = makeFactory();
  const server = buildApp(factory, config);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const host = `127.0.0.1:${config.server.port}`;
  try {
    const { body } = await send(port, host, 'GET', '/api/session', {});
    await fn((b) => send(port, host, 'POST', '/api/setup/draft', { 'x-factory-token': body.token }, b), factory);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

const complete = (factory: Factory) => ({ ...emptyDraft(factory.deps), repos: [{ id: 'a', name: 'a', location: '/tmp/a' }] });
const count = (factory: Factory) => factory.deps.ledger.all(0, 500).length;

async function assertRefused(post: Post, factory: Factory, body: unknown) {
  const draft = complete(factory);
  const before = count(factory);
  const res = await post(body);
  assert.equal(res.status, 400);
  assert.ok(String(res.body?.error).startsWith(PREFIX), `unexpected error: ${res.body?.error}`);
  assert.equal(count(factory), before);
  assert.deepEqual(currentDraft(factory.deps).draft, draft);
}

test('a complete draft posted to /api/setup/draft is accepted and recorded', T, async () => {
  await withServer(async (post, factory) => {
    const draft = complete(factory);
    const res = await post({ draft });
    assert.equal(res.status, 200);
    assert.deepEqual(currentDraft(factory.deps).draft, draft);
  });
});

test('malformed or missing drafts are refused with 400 and leave the ledger unchanged', T, async () => {
  await withServer(async (post, factory) => {
    assert.equal((await post({ draft: complete(factory) })).status, 200);
    await assertRefused(post, factory, {});
    await assertRefused(post, factory, { draft: null });
    await assertRefused(post, factory, { draft: [] });
    await assertRefused(post, factory, { draft: {} });
    await assertRefused(post, factory, complete(factory));
  });
});

test('the error names the path of the missing repository field', T, async () => {
  await withServer(async (post, factory) => {
    const res = await post({ draft: { ...emptyDraft(factory.deps), repos: [{ id: 'a' }] } });
    assert.equal(res.status, 400);
    assert.match(String(res.body?.error), /repos\.0\.location: /);
  });
});

test('an issue at the root of the draft uses the path "draft" and appends nothing', T, () => {
  const { factory } = makeFactory();
  const before = count(factory);
  const zodMessage = EnvironmentManifest.safeParse(null).error!.issues[0]!.message;
  assert.throws(() => editDraft(factory.deps, null), (e: unknown) => e instanceof SetupInputError && e.message === `${PREFIX}draft: ${zodMessage}`);
  assert.throws(() => editDraft(factory.deps, undefined), SetupInputError);
  assert.equal(count(factory), before);
});

test('several zod issues are joined with "; " in zod issue order', T, () => {
  const { factory } = makeFactory();
  const issues = EnvironmentManifest.safeParse({}).error!.issues;
  const expected = PREFIX + issues.map((i) => `${i.path.join('.') || 'draft'}: ${i.message}`).join('; ');
  assert.ok(issues.length > 1);
  assert.throws(() => editDraft(factory.deps, {}), (e: unknown) => e instanceof SetupInputError && e.message === expected);
});
