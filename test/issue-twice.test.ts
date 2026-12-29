import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { unfinishedWork } from '../src/agents/picker.ts';
import { createWork } from '../src/agents/supervisor.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import { buildApp } from '../src/server/main.ts';

const T = { timeout: 10_000 };
const link = (number: number, repo = 'acme/app') => ({ repo, number, url: '', authorAssociation: 'OWNER', injection: [] });
const repo = (id: string) => ({ id, name: id, location: `https://github.com/acme/${id}.git`, testCommand: 'npm test' });

test('AC1: only unfinished work for the same issue and repo counts', T, () => {
  const works = (status: string, o: object = {}) => ({ wk1: { id: 'wk1', repoId: 'app', status, issue: link(5), ...o } }) as any;
  for (const s of ['scoping', 'needs-info', 'spec-review', 'awaiting-approval', 'split-proposed', 'splitting', 'queued', 'running', 'waiting-quota', 'blocked']) assert.equal(unfinishedWork(works(s), 'app', 5), 'wk1', s);
  for (const s of ['done', 'failed', 'halted', 'cancelled', 'interrupted', 'rejected', 'split']) assert.equal(unfinishedWork(works(s), 'app', 5), undefined, s);
  assert.equal(unfinishedWork(works('running'), 'app', 6), undefined);
  assert.equal(unfinishedWork(works('running'), 'lib', 5), undefined);
  assert.equal(unfinishedWork(works('running', { issue: undefined }), 'app', 5), undefined);
  assert.equal(unfinishedWork({}, 'app', 5), undefined);
});

type Call = { status: number; body: any };
function send(port: number, host: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Call> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: body === undefined ? 'GET' : 'POST', path, headers: { host, 'content-type': 'application/json', ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('AC2: the server starts an issue once, also for two requests at the same moment', T, async (t) => {
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-twice-')), '.factory') });
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  factory.boot();
  factory.manifest = () => ({ repos: [repo('app'), repo('lib')] }) as any;
  factory.submitWork = async (input) => createWork(factory.deps, input);
  let waiting: (() => void)[] = [];
  let together = 1;
  const readIssue = async (_gh: unknown, name: string, ref: string) => {
    await new Promise<void>((r) => { waiting.push(r); if (waiting.length === together) { waiting.forEach((w) => w()); waiting = []; } });
    return { title: 'Fix', request: 'Fix it', issue: link(Number(ref), name) };
  };
  const server = buildApp(factory, config, { readIssue });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const host = `127.0.0.1:${config.server.port}`;
  const { token } = (await send(port, host, '/api/session', {})).body;
  const start = (repoId: string, issue: string) => send(port, host, '/api/work/from-issue', { 'x-factory-token': token }, { repoId, issue });
  const count = () => Object.keys(factory.projector.state.works).length;

  together = 2;
  const both = await Promise.all([start('app', '5'), start('app', '5')]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const id = both.find((r) => r.status === 200)!.body.id;
  const refused = `issue #5 already has unfinished work: ${id}`;
  assert.equal(both.find((r) => r.status === 409)!.body.error, refused);
  assert.equal(count(), 1);

  together = 1;
  assert.deepEqual(await start('app', '5'), { status: 409, body: { error: refused } });
  assert.equal((await start('app', '6')).status, 200);
  assert.equal((await start('lib', '5')).status, 200);
  assert.equal(count(), 3);

  factory.deps.ledger.append({ stream: `work:${id}`, type: 'work.finished', actor: 'factory', payload: { status: 'failed', runId: 'run_1' } });
  assert.equal((await start('app', '5')).status, 200);
  assert.equal(count(), 4);
});
