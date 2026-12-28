import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { Picker } from '../src/agents/picker-loop.ts';
import { pickerStatus, switchPicker } from '../src/agents/picker-status.ts';
import { buildApp } from '../src/server/main.ts';

const T = { timeout: 20_000 };
const REPOS = [{ id: 'app', location: 'https://github.com/acme/app.git' }, { id: 'lib', location: 'https://github.com/acme/lib.git' }, { id: 'local', location: '/tmp/local' }];
const picker = { ...DEFAULT_CONFIG.picker, repos: { app: true, local: true } };

/** A stand-in factory whose ledger holds `events`, oldest first, in the stream `factory`. */
function setup(events: [type: string, payload?: object][] = [], readOnly = false) {
  const log: any[] = events.map(([type, payload = {}], i) => ({ stream: 'factory', type, payload, actor: 'factory:picker', ts: `2026-06-01T12:00:0${i}.000Z` }));
  const factory: any = { readOnly, quotaHold: null, manifest: () => ({ repos: REPOS, permissions: { branchPrefix: 'factory/' } }), projector: { state: { works: {}, runs: {} } }, deps: { online: async () => true, ledger: { stream: (s: string) => log.filter((e) => e.stream === s), append: (e: any) => { log.push({ ts: '2026-06-01T13:00:00.000Z', ...e }); return e; } } } };
  return { factory, log, status: () => pickerStatus(factory, { picker }) };
}

test('AC1: the status names the GitHub repos the picker is on for, and what the latest look did', T, () => {
  assert.deepEqual(setup().status(), { on: ['app'], label: 'ready', paused: false });
  const h = setup([['picker.waiting', { wait: 'x' }], ['factory.booted', { head: 1 }], ['picker.started', { started: 'wk1', issue: 5 }], ['factory.quota.held']]);
  assert.deepEqual(h.status(), { on: ['app'], label: 'ready', paused: false, last: { at: '2026-06-01T12:00:02.000Z', started: 'wk1', issue: 5 } });
  const none = setup();
  none.factory.manifest = () => undefined;
  assert.deepEqual(none.status().on, []);
});
test('AC2: a pause lasts until a resume, and hides what earlier looks did', T, () => {
  const paused = setup([['picker.waiting', { wait: 'x' }], ['picker.paused']]);
  assert.deepEqual(paused.status(), { on: ['app'], label: 'ready', paused: true });
  assert.equal(setup([['picker.paused'], ['picker.waiting', { wait: 'paused by a person' }]]).status().paused, true);
  assert.deepEqual(setup([['picker.waiting', { wait: 'x' }], ['picker.paused'], ['picker.unpaused']]).status(), { on: ['app'], label: 'ready', paused: false });
  assert.equal(setup([['picker.paused'], ['picker.unpaused'], ['picker.waiting', { wait: 'y' }]]).status().last?.wait, 'y');
});
test('AC3: pause and resume are recorded as a person, and the picker obeys them', T, async () => {
  const h = setup();
  const loop = new Picker(h.factory, { picker }, { gh: async () => ({ code: 0, stdout: '[]', stderr: '' }) });
  switchPicker(h.factory, false);
  assert.deepEqual([h.log.at(-1).stream, h.log.at(-1).type, h.log.at(-1).actor, h.log.at(-1).payload], ['factory', 'picker.paused', 'user', {}]);
  assert.deepEqual(await loop.look(), { wait: 'paused by a person' });
  switchPicker(h.factory, true);
  assert.deepEqual([h.log.at(-1).type, h.log.at(-1).actor, h.status().paused], ['picker.unpaused', 'user', false]);
  assert.deepEqual(await loop.look(), { wait: 'no open issue is labelled "ready"' });
});
test('AC4: a read-only factory refuses both with 409 and records nothing', T, () => {
  const h = setup([], true);
  for (const on of [true, false]) assert.throws(() => switchPicker(h.factory, on), (e: any) => e.status === 409 && e.message === 'the factory is read-only');
  assert.equal(h.log.length, 0);
});
test('AC5: the server gives the status in /api/state, and pauses and resumes with a token only', T, async (t) => {
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-picker-')), '.factory') });
  config.server.port = 0;
  config.picker.label = 'go';
  const factory = new Factory(createDeps(config));
  factory.boot();
  const server = buildApp(factory, config);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.closeAllConnections(); server.close(); factory.deps.ledger.close(); });
  const call = (method: string, path: string, token = '') => new Promise<{ status?: number; json: any }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method, path, headers: { host: '127.0.0.1:0', 'content-type': 'application/json', 'x-factory-token': token } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; }).on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
    });
    req.on('error', reject).end(method === 'POST' ? '{}' : undefined);
  });
  const status = async () => (await call('GET', '/api/state')).json.picker;
  assert.deepEqual(await status(), { on: [], label: 'go', paused: false });
  const { token } = (await call('GET', '/api/session')).json;
  assert.equal((await call('POST', '/api/picker/pause')).status, 403);
  assert.equal((await status()).paused, false);
  assert.deepEqual(await call('POST', '/api/picker/pause', token), { status: 200, json: { ok: true } });
  assert.equal((await status()).paused, true);
  assert.deepEqual(await call('POST', '/api/picker/resume', token), { status: 200, json: { ok: true } });
  assert.equal((await status()).paused, false);
});
