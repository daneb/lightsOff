import { test, before, after } from 'node:test';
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
import { buildApp } from '../src/server/main.ts';
const T = { timeout: 20_000 };
type Res = { status: number; json: any };
let factory: Factory, server: Server, port = 0, token = '', tripSeq = 0, repoId = '';
const call = (body: unknown, tok?: string) => new Promise<Res>((resolve, reject) => {
  const headers: Record<string, string> = { host: '127.0.0.1:0', 'content-type': 'application/json' };
  if (tok) headers['x-factory-token'] = tok;
  const req = request({ host: '127.0.0.1', port, method: body === undefined ? 'GET' : 'POST', path: body === undefined ? '/api/session' : '/api/interventions', headers }, (res) => {
    let text = ''; res.on('data', (c) => { text += c; });
    res.on('end', () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined }));
  });
  req.on('error', reject); req.end(body === undefined ? '' : JSON.stringify(body));
});
const interventions = () => factory.deps.ledger.stream('factory').filter((e) => e.type === 'operator.intervention');
const post = (body: unknown) => call(body, token);
const statuses = async (bodies: unknown[]) => { const out: number[] = []; for (const b of bodies) out.push((await post(b)).status); return out; };
before(async () => {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-interventions-http-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest'; config.server.port = 0;
  factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  factory.boot(); factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  repoId = (factory.projector.state.setup.manifest as { repos: { id: string }[] }).repos[0]!.id;
  const ledger = factory.deps.ledger;
  ledger.append({ stream: 'work:w_iv', type: 'work.created', actor: 'user', payload: { title: 'seed', repoId } });
  ledger.append({ stream: 'run:r_iv', type: 'run.started', actor: 'factory', payload: { workId: 'w_iv', repoId, track: 'S', traceId: 't', stages: [] } });
  ledger.append({ stream: 'run:r_iv', type: 'stage.started', actor: 'factory', payload: { stageId: 's1', role: 'developer', sliceId: null } });
  tripSeq = ledger.append({ stream: 'run:r_iv', type: 'tripwire.tripped', actor: 'factory:tripwire', payload: { stageId: 's1', role: 'developer', id: 'shell-denied', severity: 'high', message: 'denied' } }).seq;
  server = buildApp(factory, config);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
  token = String((await call(undefined)).json.token);
}, { timeout: 60_000 });
after(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
test('AC1: a valid intervention appends one operator.intervention by user and returns its seq', T, async () => {
  const before = interventions().length;
  const res = await post({ kind: 'manual-fix', note: 'fixed by hand', runId: 'r_iv', workId: 'w_iv', repoId });
  assert.equal(res.status, 200);
  const all = interventions();
  assert.equal(all.length, before + 1);
  assert.equal(all.at(-1)!.actor, 'user');
  assert.deepEqual(all.at(-1)!.payload, { kind: 'manual-fix', note: 'fixed by hand', runId: 'r_iv', workId: 'w_iv', repoId });
  assert.deepEqual(res.json, { seq: all.at(-1)!.seq });
});
test('AC2: missing or invalid token is 403 and appends nothing', T, async () => {
  const before = interventions().length;
  assert.equal((await call({ kind: 'other', note: 'n' })).status, 403);
  assert.equal((await call({ kind: 'other', note: 'n' }, 'wrong-token')).status, 403);
  assert.equal(interventions().length, before);
});
test('AC3/AC9/AC5: each non-false-alarm kind with only a note is accepted without references; 500-char note ok', T, async () => {
  const kinds = ['plan-override', 'manual-rebase', 'command-override', 'pr-edited', 'manual-fix', 'other'];
  assert.deepEqual(await statuses(kinds.map((kind) => ({ kind, note: 'n' }))), kinds.map(() => 200));
  assert.deepEqual(interventions().slice(-6).map((e) => e.payload), kinds.map((kind) => ({ kind, note: 'n' })));
  assert.equal((await post({ kind: 'other', note: 'x'.repeat(500) })).status, 200);
});
test('AC4/AC5/AC6/AC7/AC8/AC10/AC11: invalid bodies are 400 and append nothing', T, async () => {
  const before = interventions().length;
  const bad = [
    { note: 'n' }, { kind: 'nope', note: 'n' }, { kind: 'other', note: '' }, { kind: 'other', note: 'x'.repeat(501) },
    { kind: 'other', note: 'n', runId: 'r_missing' }, { kind: 'other', note: 'n', workId: 'w_missing' }, { kind: 'other', note: 'n', repoId: 'repo_missing' },
    { kind: 'false-alarm', note: 'n', runId: 'r_iv' }, { kind: 'false-alarm', note: 'n', runId: 'r_iv', tripSeq: tripSeq - 1 },
  ];
  assert.deepEqual(await statuses(bad), bad.map(() => 400));
  assert.equal(interventions().length, before);
});
test('AC12/AC13: false-alarm records tripSeq and tripwireId; a duplicate is 409 and appends nothing', T, async () => {
  assert.equal((await post({ kind: 'false-alarm', note: 'benign', runId: 'r_iv', tripSeq })).status, 200);
  assert.deepEqual(interventions().at(-1)!.payload, { kind: 'false-alarm', note: 'benign', runId: 'r_iv', tripSeq, tripwireId: 'shell-denied' });
  const before = interventions().length;
  assert.equal((await post({ kind: 'false-alarm', note: 'again', runId: 'r_iv', tripSeq })).status, 409);
  assert.equal(interventions().length, before);
});
test('AC14: an identical non-false-alarm request appends a second event', T, async () => {
  const before = interventions().length;
  assert.deepEqual(await statuses([{ kind: 'pr-edited', note: 'same', runId: 'r_iv' }, { kind: 'pr-edited', note: 'same', runId: 'r_iv' }]), [200, 200]);
  assert.equal(interventions().length, before + 2);
});
