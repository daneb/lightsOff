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
import { IssueError, type IssueRequest } from '../src/agents/issues.ts';
import { buildApp } from '../src/server/main.ts';

const T = { timeout: 10_000 };
const LINK = { repo: 'owner/name', number: 42, url: 'https://github.com/owner/name/issues/42', authorAssociation: 'OWNER', injection: [] };
const ISSUE: IssueRequest = { title: 'Fix the bug', request: '# Fix the bug\n\nbody', issue: LINK };
const MANIFEST = {
  driver: { name: 'mock', ssoConfirmed: true }, credentials: [], notes: [],
  repos: [{ id: 'R', name: 'name', location: 'https://github.com/owner/name.git', testCommand: 'npm test' }, { id: 'L', name: 'l', location: '/tmp/local', testCommand: 'npm test' }],
  permissions: { push: false, openPr: 'none', branchPrefix: 'factory/' }, constraints: { maxChangedLines: 200, maxFiles: 8 },
} as any;

type Call = { status: number; body: any };
type Fake = (gh: unknown, repo: string, ref: string) => Promise<IssueRequest>;

function send(port: number, host: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Call> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: body === undefined ? 'GET' : 'POST', path, headers: { host, 'content-type': 'application/json', ...headers }, timeout: 5_000 }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : null }));
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function withServer(readIssue: Fake, fn: (post: (body: unknown) => Promise<Call>, reads: string[][], submits: any[]) => Promise<void>) {
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-issue-')), '.factory') });
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  factory.boot();
  factory.manifest = () => MANIFEST;
  const reads: string[][] = [];
  const submits: any[] = [];
  factory.submitWork = async (input) => { submits.push(input); return 'wk_new'; };
  const fake: Fake = async (gh, repo, ref) => { reads.push([repo, ref]); return readIssue(gh, repo, ref); };
  const server = buildApp(factory, config, { readIssue: fake });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const host = `127.0.0.1:${config.server.port}`;
  try {
    const { body } = await send(port, host, '/api/session', {});
    await fn((b) => send(port, host, '/api/work/from-issue', { 'x-factory-token': body.token }, b), reads, submits);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test('POST /api/work/from-issue reads the issue and submits spec work linked to it', T, async () => {
  await withServer(async () => ISSUE, async (post, reads, submits) => {
    const res = await post({ repoId: 'R', issue: '#42' });
    assert.deepEqual(res, { status: 200, body: { id: 'wk_new' } });
    assert.deepEqual(reads, [['owner/name', '#42']]);
    assert.deepEqual(submits, [{ title: 'Fix the bug', request: ISSUE.request, repoId: 'R', mode: 'spec', issue: LINK }]);
  });
});

test('an unknown repoId is 404 and reads no issue', T, async () => {
  await withServer(async () => ISSUE, async (post, reads, submits) => {
    const res = await post({ repoId: 'nope', issue: '#1' });
    assert.equal(res.status, 404);
    assert.deepEqual([reads, submits], [[], []]);
  });
});

test('a repo that is not a GitHub remote is 400 and creates no work', T, async () => {
  await withServer(async () => ISSUE, async (post, _reads, submits) => {
    const res = await post({ repoId: 'L', issue: '#1' });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /not a GitHub remote/i);
    assert.deepEqual(submits, []);
  });
});

test('a missing issue field is 400 saying issue is required', T, async () => {
  await withServer(async () => ISSUE, async (post, reads, submits) => {
    const res = await post({ repoId: 'R' });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /issue.*required/i);
    assert.deepEqual([reads, submits], [[], []]);
  });
});

test('a whitespace-only issue field is 400 saying issue is required', T, async () => {
  await withServer(async () => ISSUE, async (post, reads, submits) => {
    const res = await post({ repoId: 'R', issue: '   ' });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /issue.*required/i);
    assert.deepEqual([reads, submits], [[], []]);
  });
});

test('an IssueError(400) from readIssue maps to 400 with its message and creates no work', T, async () => {
  await withServer(async () => { throw new IssueError(400, 'issue #42 is closed'); }, async (post, _reads, submits) => {
    const res = await post({ repoId: 'R', issue: '#42' });
    assert.deepEqual(res, { status: 400, body: { error: 'issue #42 is closed' } });
    assert.deepEqual(submits, []);
  });
});

test('an IssueError(502) from readIssue maps to 502 with its message and creates no work', T, async () => {
  await withServer(async () => { throw new IssueError(502, 'gh failed: boom'); }, async (post, _reads, submits) => {
    const res = await post({ repoId: 'R', issue: '#42' });
    assert.deepEqual(res, { status: 502, body: { error: 'gh failed: boom' } });
    assert.deepEqual(submits, []);
  });
});
