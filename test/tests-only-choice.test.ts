import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { workStream } from '../src/agents/supervisor.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest } from '../src/drivers/types.ts';
import type { IssueRequest } from '../src/agents/issues.ts';
import { Projector } from '../src/core/projections.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { buildApp } from '../src/server/main.ts';

const T = { timeout: 15_000 };
const E2E = { timeout: 120_000 };
const LINK = { repo: 'owner/name', number: 42, url: 'https://github.com/owner/name/issues/42', authorAssociation: 'OWNER', injection: [] };
const ISSUE: IssueRequest = { title: 'Fix the bug', request: '# Fix the bug\n\nbody', issue: LINK };
const MANIFEST = {
  driver: { name: 'mock', ssoConfirmed: true }, credentials: [], notes: [],
  repos: [{ id: 'R', name: 'name', location: 'https://github.com/owner/name.git', testCommand: 'npm test' }],
  permissions: { push: false, openPr: 'none', branchPrefix: 'factory/' }, constraints: { maxChangedLines: 200, maxFiles: 8 },
} as any;
const KIND_ERROR = '`kind` must be `tests-only` or left out';
const HINT = "No source file changes. The factory plants small mistakes in the code, and the new tests must catch at least one that today's tests miss. You approve both the plan and the merge.";
const SENTENCE = 'This work only adds tests for code that already works: `sourcePaths` lists the source files under test, which must not change, and `estimatedLines` counts lines of tests.';
const WORK = { path: '/api/work', body: { title: 't', request: 'r', repoId: 'R' }, today: { title: 't', request: 'r', repoId: 'R', mode: 'request', grants: [] } };
const FROM_ISSUE = { path: '/api/work/from-issue', body: { repoId: 'R', issue: '#42' }, today: { title: 'Fix the bug', request: ISSUE.request, repoId: 'R', mode: 'spec', issue: LINK } };
const ROUTES = [WORK, FROM_ISSUE];

type Call = { status: number; body: any };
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

async function postTo(path: string, body: unknown) {
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-kind-')), '.factory') });
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  factory.boot();
  factory.manifest = () => MANIFEST;
  const reads: string[][] = [];
  const submits: any[] = [];
  factory.submitWork = async (input) => { submits.push(input); return 'wk_new'; };
  const server = buildApp(factory, config, { readIssue: async (_gh, repo, ref) => { reads.push([repo, ref]); return ISSUE; } });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  const host = `127.0.0.1:${config.server.port}`;
  try {
    const session = await send(port, host, '/api/session', {});
    const res = await send(port, host, path, { 'x-factory-token': session.body.token }, body);
    return { res, reads, submits };
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

for (const route of ROUTES) {
  test(`AC1: ${route.path} passes kind tests-only to submitWork`, T, async () => {
    const { res, submits } = await postTo(route.path, { ...route.body, kind: 'tests-only' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(submits, [{ ...route.today, kind: 'tests-only' }]);
  });
  for (const [name, extra] of [['missing', {}], ['null', { kind: null }], ['empty', { kind: '' }]] as const) {
    test(`AC2: ${route.path} with kind ${name} submits ordinary work without a kind key`, T, async () => {
      const { submits } = await postTo(route.path, { ...route.body, ...extra });
      assert.equal(submits.length, 1);
      assert.equal('kind' in submits[0], false);
      assert.deepEqual(submits[0], route.today);
    });
  }
  for (const kind of ['feature', 'TESTS-ONLY', 'tests only', 42, true, {}, ['tests-only']]) {
    test(`AC3: ${route.path} rejects kind ${JSON.stringify(kind)} with 400 before reading or submitting`, T, async () => {
      const { res, reads, submits } = await postTo(route.path, { ...route.body, kind });
      assert.deepEqual(res, { status: 400, body: { error: KIND_ERROR } });
      assert.deepEqual([reads, submits], [[], []]);
    });
  }
}

let seq = 0;
const ev = (stream: string, type: string, payload: Record<string, unknown> = {}): LedgerEvent => {
  seq++;
  return { seq, id: `e${seq}`, ts: '2026-01-01T00:00:00.000Z', stream, type, actor: 'user', payload, payloadHash: '', prevHash: '', hash: `h${seq}` };
};
const project = (extra: Record<string, unknown>) => new Projector().applyAll([ev(workStream('w1'), 'work.created', { title: 'w', repoId: 'R', ...extra })]).state;

test('AC4: a work.created event with kind tests-only projects a tests-only work item', T, () => {
  assert.equal((project({ kind: 'tests-only' }).works.w1 as any).kind, 'tests-only');
});
for (const kind of [undefined, 'feature', null, '', 5]) {
  test(`AC4: a work.created event with kind ${String(kind)} projects a work item without a kind key`, T, () => {
    assert.equal('kind' in project(kind === undefined ? {} : { kind }).works.w1, false);
  });
}

const workTsx = readFileSync(new URL('../web/src/views/Work.tsx', import.meta.url), 'utf8');
let v: ViteDevServer;
let cacheDir: string;
let Work: FunctionComponent<{ state: unknown; route: string[]; go: (p: string) => void }>;
let Pipeline: FunctionComponent<{ run: unknown }>;
before(async () => {
  cacheDir = mkdtempSync(join(tmpdir(), 'tests-only-choice-'));
  v = await createServer({ root: 'web', configFile: false, cacheDir, server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom', logLevel: 'error', optimizeDeps: { noDiscovery: true, include: [] } });
  const none: Record<string, any> = {};
  Work = (await v.ssrLoadModule('/src/views/Work.tsx').catch(() => none)).Work;
  Pipeline = (await v.ssrLoadModule('/src/components/Pipeline.tsx').catch(() => none)).Pipeline;
}, T);
after(async () => {
  await v?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
}, T);

const newWorkHtml = () => renderToStaticMarkup(createElement(Work, { state: { setup: { manifest: MANIFEST }, works: {} }, route: ['work'], go: () => {} }));
const kindSelect = (html: string) => html.slice(html.indexOf('Kind of work'), html.indexOf('</select>', html.indexOf('Kind of work')));

test('AC5: the Kind of work select sits between the repository and From issue', T, () => {
  const html = newWorkHtml();
  const kind = html.indexOf('Kind of work');
  assert.ok(html.indexOf('Target repository') < kind && kind >= 0 && kind < html.indexOf('From issue'), html);
});
test('AC5: the Kind of work select has exactly the two options, the first chosen', T, () => {
  const select = kindSelect(newWorkHtml());
  assert.deepEqual([...select.matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((m) => m[1]), ['New or changed behaviour', 'Tests only: the code already works']);
  assert.match(select, /<option[^>]*selected=""[^>]*>New or changed behaviour</);
});
test('AC5: the tests-only hint is not shown while the first option is chosen, and is in the source', T, () => {
  assert.equal(newWorkHtml().includes(HINT), false);
  assert.ok(workTsx.includes(HINT));
});
test('AC5: both submit paths put the chosen kind in the request body', T, () => {
  assert.match(workTsx, /post\('\/api\/work', \{[^}]*kind/);
  assert.match(workTsx, /post\('\/api\/work\/from-issue', \{[^}]*kind/);
  assert.ok(workTsx.includes("'tests-only'"));
});

const detailHtml = (extra: Record<string, unknown>) => renderToStaticMarkup(createElement(Work, { state: { ...project(extra), setup: { manifest: MANIFEST } }, route: ['work', 'w1'], go: () => {} }));
test('AC6: a tests-only work item shows a tests only badge', T, () => {
  assert.ok(detailHtml({ kind: 'tests-only' }).includes('>tests only<'));
});
test('AC6: a work item without kind shows no tests only badge', T, () => {
  assert.equal(detailHtml({}).includes('tests only'), false);
});
test('AC6: the stage chain labels the mistake-planner stage Mistakes', T, () => {
  const html = renderToStaticMarkup(createElement(Pipeline, { run: { plannedStages: ['spec-writer', 'mistake-planner'], stages: [], status: 'running' } }));
  assert.ok(html.includes('<div class="pipe-label">Mistakes</div>'), html);
});

class ArchitectSpy extends MockDriver {
  prompts: string[] = [];
  override async run(req: DriverRequest) {
    if (req.contract.role === 'architect') this.prompts.push(req.prompt);
    return super.run(req);
  }
}
/** Track M (new dependency + migration + session), so the plan has a design step. */
const M_REQUEST = 'Add a slugify(text) function to textkit.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nThis adds a new dependency on zod and changes the database schema and the login session.';
async function architectPrompt(kind: boolean) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-arch-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const driver = new ArchitectSpy(0);
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot(); factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const workId = await factory.submitWork({ title: 'slugify', request: M_REQUEST, mode: 'request', ...(kind ? { kind: 'tests-only' as const } : {}) });
  const work = () => factory.projector.state.works[workId];
  for (let i = 0; work()?.status !== 'awaiting-approval' && !work()?.runIds.length && i < 600; i++) await new Promise((r) => setTimeout(r, 50));
  if (work()?.status === 'awaiting-approval') factory.approvePlan(workId);
  await factory.idle(60_000).catch(() => {});
  return driver.prompts.join('\n');
}
test('AC7: the architect task for tests-only work explains tests-only work', E2E, async () => {
  const prompt = await architectPrompt(true);
  assert.ok(prompt.includes('Design this change and slice it'), 'the architect ran');
  assert.ok(prompt.includes(SENTENCE), prompt.slice(0, 2000));
});
test('AC7: the architect task for ordinary work does not have the tests-only sentence', E2E, async () => {
  const prompt = await architectPrompt(false);
  assert.ok(prompt.includes('Design this change and slice it'), prompt.slice(0, 2000));
  assert.equal(prompt.includes(SENTENCE), false);
});
