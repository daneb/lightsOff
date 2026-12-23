import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig, type Track } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { buildApp } from '../src/server/main.ts';
const T = { timeout: 180_000 };

// Closed here too: a server left open by a setup that failed keeps this file, and the whole suite, from ending.
const servers: Server[] = [];
after(() => servers.forEach((s) => { s.closeAllConnections(); s.close(); }));
type Ev = { type: string; actor: string; payload: Record<string, unknown> };
/** Track M (new dependency + migration + session), so the plan includes the architect. */
const M_REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.\n\nThis adds a new dependency on zod and changes the database schema and the login session.';
async function until(pred: () => boolean, what: string, ms = 60_000) {
  for (const end = Date.now() + ms; !pred(); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
}
const status = (f: Factory, runId: string) => f.projector.state.runs[runId]?.status ?? '';
const evs = (f: Factory, runId: string) => f.deps.ledger.stream(runStream(runId)) as unknown as Ev[];
const isDesign = (type: string) => (e: Ev) => e.type === type && e.payload.kind === 'design';

/** Boots a gated factory, serves it on an ephemeral port and pauses one M-track run for design approval. */
async function pausedRun() {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-design-http-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  (config.pipeline as { designApprovalFrom?: Track }).designApprovalFrom = 'M';
  config.drivers.default = 'manifest'; config.server.port = 0;
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  factory.boot(); factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const server: Server = buildApp(factory, config);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  /** The app only answers to host headers built from `config.server.port`, which is 0 here. */
  const call = (method: string, path: string, body?: unknown, token?: string) => new Promise<{ status: number; json: any }>((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const headers: Record<string, string> = { host: '127.0.0.1:0', 'content-type': 'application/json' };
    if (token) headers['x-factory-token'] = token;
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = ''; res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined }));
    });
    req.on('error', reject); req.end(data);
  });
  const token = String((await call('GET', '/api/session')).json.token);
  const workId = await factory.submitWork({ title: 'slugify', request: M_REQUEST, mode: 'request' });
  const work = () => factory.projector.state.works[workId];
  await until(() => work()?.status === 'awaiting-approval' || (work()?.runIds.length ?? 0) > 0, 'plan');
  if (!work().runIds.length) factory.approvePlan(workId);
  await until(() => work().runIds.length > 0, 'dispatch');
  const runId = work().runIds[0];
  await until(() => ['awaiting-approval', 'completed', 'failed', 'halted'].includes(status(factory, runId)), 'design pause');
  assert.ok(evs(factory, runId).some(isDesign('run.awaiting-approval')), 'precondition: run paused for design approval');
  const close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  return { factory, runId, token, call, close };
}

test('AC12: POST /api/runs/:id/approve-design with {} approves the design and the run completes', T, async () => {
  const { factory, runId, token, call, close } = await pausedRun();
  try {
    const res = await call('POST', `/api/runs/${runId}/approve-design`, {}, token);
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true });
    await factory.idle();
    assert.equal(evs(factory, runId).find(isDesign('run.approved'))?.actor, 'user');
    assert.equal(status(factory, runId), 'completed');
  } finally { await close(); }
});

test('AC12: POST /api/runs/:id/approve-design with { ok: true } approves the design', T, async () => {
  const { factory, runId, token, call, close } = await pausedRun();
  try {
    const res = await call('POST', `/api/runs/${runId}/approve-design`, { ok: true }, token);
    assert.deepEqual(res.json, { ok: true });
    await factory.idle();
    assert.ok(evs(factory, runId).some(isDesign('run.approved')));
    assert.equal(status(factory, runId), 'completed');
  } finally { await close(); }
});

test('AC13/AC14: { ok: false } declines the design and fails the run; a second call has nothing pending (409)', T, async () => {
  const { factory, runId, token, call, close } = await pausedRun();
  try {
    const res = await call('POST', `/api/runs/${runId}/approve-design`, { ok: false }, token);
    assert.deepEqual(res.json, { ok: true });
    await factory.idle();
    assert.ok(evs(factory, runId).some(isDesign('run.declined')));
    assert.equal(status(factory, runId), 'failed');
    assert.match(factory.projector.state.runs[runId].haltReason ?? '', /design declined/);
    assert.equal((await call('POST', `/api/runs/${runId}/approve-design`, {}, token)).status, 409);
    assert.equal((await call('POST', '/api/runs/run_unknown/approve-design', {}, token)).status, 409);
  } finally { await close(); }
});

test('AC15: without a valid token the route answers 403 and the design stays pending', T, async () => {
  const { factory, runId, token, call, close } = await pausedRun();
  try {
    assert.equal((await call('POST', `/api/runs/${runId}/approve-design`, { ok: true })).status, 403);
    assert.equal((await call('POST', `/api/runs/${runId}/approve-design`, { ok: true }, 'wrong-token')).status, 403);
    assert.ok(!evs(factory, runId).some((e) => isDesign('run.approved')(e) || isDesign('run.declined')(e)));
    assert.equal(status(factory, runId), 'awaiting-approval');
    assert.deepEqual((await call('POST', `/api/runs/${runId}/approve-design`, { ok: false }, token)).json, { ok: true });
    await factory.idle();
  } finally { await close(); }
});
