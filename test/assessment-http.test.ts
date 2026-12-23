import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { assessRun } from '../src/core/assessment.ts';
import { buildApp } from '../src/server/main.ts';

const T = { timeout: 180_000 };

// Closed here too: a server left open by a setup that failed keeps this file, and the whole suite, from ending.
const servers: Server[] = [];
after(() => servers.forEach((s) => { s.closeAllConnections(); s.close(); }));
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.';

async function waitFor<V>(probe: () => V | undefined, what: string, ms = 60_000): Promise<V> {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 20))) {
    const v = probe();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}

/** Serves a factory on an ephemeral port with one ended run; `engineThrows` makes the first assessment fail. */
async function endedRun(engineThrows = false) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-assess-http-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest'; config.server.port = 0;
  const engine = { throws: engineThrows };
  const assess: typeof assessRun = (run) => { if (engine.throws) { engine.throws = false; throw new Error('boom'); } return assessRun(run); };
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }), { assess });
  factory.boot(); factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const server: Server = buildApp(factory, config);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  const call = (method: string, path: string, token?: string) => new Promise<{ status: number; json: any }>((resolve, reject) => {
    const headers: Record<string, string> = { host: '127.0.0.1:0', 'content-type': 'application/json' };
    if (token) headers['x-factory-token'] = token;
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = ''; res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined }));
    });
    req.on('error', reject); req.end(method === 'GET' ? '' : '{}');
  });
  const close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  const token = String((await call('GET', '/api/session')).json.token);
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  const runId = await waitFor(() => factory.projector.state.works[workId]?.runIds[0], 'a run');
  const types = () => factory.deps.ledger.stream(runStream(runId)).map((e) => e.type);
  await waitFor(() => types().some((t) => t === 'run.assessed' || t === 'run.assessment.failed') || undefined, 'the run to be assessed');
  return { factory, runId, token, call, close, types };
}

test('AC1: GET /api/runs/:id/assessment returns 200 and the projected assessment', T, async () => {
  const { factory, runId, call, close } = await endedRun();
  try {
    const res = await call('GET', `/api/runs/${runId}/assessment`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, factory.projector.state.runs[runId]!.assessment);
  } finally { await close(); }
});

test('AC2: GET /api/runs/:id/assessment of an unknown run is 404 with an error', T, async () => {
  const { call, close } = await endedRun();
  try {
    const res = await call('GET', '/api/runs/run_doesnotexist/assessment');
    assert.equal(res.status, 404);
    assert.equal(typeof res.json?.error, 'string');
  } finally { await close(); }
});

test('AC3: GET /api/runs/:id/assessment of a run whose engine threw is 404 with an error', T, async () => {
  const { runId, call, close } = await endedRun(true);
  try {
    const res = await call('GET', `/api/runs/${runId}/assessment`);
    assert.equal(res.status, 404);
    assert.equal(typeof res.json?.error, 'string');
  } finally { await close(); }
});

test('AC4: POST /api/runs/:id/assessment assesses a run without one; a following GET returns the same body', T, async () => {
  const { runId, token, call, close } = await endedRun(true);
  try {
    const post = await call('POST', `/api/runs/${runId}/assessment`, token);
    assert.equal(post.status, 200);
    assert.equal(post.json?.status, 'completed');
    const get = await call('GET', `/api/runs/${runId}/assessment`);
    assert.equal(get.status, 200);
    assert.deepEqual(get.json, post.json);
  } finally { await close(); }
});

test('AC5: POST /api/runs/:id/assessment on an assessed run is 409 and leaves exactly one run.assessed', T, async () => {
  const { runId, token, call, close, types } = await endedRun();
  try {
    const res = await call('POST', `/api/runs/${runId}/assessment`, token);
    assert.equal(res.status, 409);
    assert.equal(typeof res.json?.error, 'string');
    assert.equal(types().filter((t) => t === 'run.assessed').length, 1);
  } finally { await close(); }
});

test('AC6: POST /api/runs/:id/assessment on an unknown run is 404 with an error', T, async () => {
  const { token, call, close } = await endedRun();
  try {
    const res = await call('POST', '/api/runs/run_doesnotexist/assessment', token);
    assert.equal(res.status, 404);
    assert.equal(typeof res.json?.error, 'string');
  } finally { await close(); }
});

test('AC7: POST /api/runs/:id/assessment without a token is 403 and appends nothing', T, async () => {
  const { runId, call, close, types } = await endedRun(true);
  try {
    const before = types().length;
    const res = await call('POST', `/api/runs/${runId}/assessment`);
    assert.equal(res.status, 403);
    assert.equal(types().length, before);
  } finally { await close(); }
});
