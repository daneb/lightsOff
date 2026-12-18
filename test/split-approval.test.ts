import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assess, createWork, loadWork, workStream } from '../src/agents/supervisor.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import { Projector } from '../src/core/projections.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { buildApp } from '../src/server/main.ts';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';

const T = { timeout: 10_000 };
const MANIFEST = {
  driver: { name: 'mock', ssoConfirmed: true }, repos: [{ id: 'r', name: 'r', location: '/nonexistent/r', testCommand: 'npm test' }], credentials: [],
  permissions: { push: false, openPr: 'none', branchPrefix: 'factory/' }, constraints: { maxChangedLines: 200, maxFiles: 8 }, notes: [],
} as any;
const REQUEST = `Add a slugify(text) helper so consumers stop re-implementing URL slugs inconsistently.

- Given "Hello World" when slugify is called then it returns "hello-world"
- Given a non-string when slugify is called then it throws a TypeError

Non-goals: transliteration.`;

function freshDeps() {
  const config = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-split-')), '.factory') }) as any;
  config.server.port = 0;
  return createDeps(config, { mock: new MockDriver(0) });
}
const createdPayload = (deps: ReturnType<typeof freshDeps>, id: string) =>
  [...deps.ledger.stream(workStream(id))].find((e) => e.type === 'work.created')!.payload as Record<string, unknown>;
const view = (deps: ReturnType<typeof freshDeps>, id: string) => new Projector().applyAll([...deps.ledger.stream(workStream(id))]).state.works[id];

test('createWork records parentId and dependsOn on the work.created event, WorkState and WorkView', T, () => {
  const deps = freshDeps();
  const id = createWork(deps, { title: 'child', request: REQUEST, repoId: 'r', mode: 'request', parentId: 'wk_parent', dependsOn: ['wk_a', 'wk_b'] });
  const payload = createdPayload(deps, id);
  assert.equal(payload.parentId, 'wk_parent');
  assert.deepEqual(payload.dependsOn, ['wk_a', 'wk_b']);
  const w = loadWork(deps, id)!;
  assert.equal(w.parentId, 'wk_parent');
  assert.deepEqual(w.dependsOn, ['wk_a', 'wk_b']);
  const v = view(deps, id);
  assert.equal(v.parentId, 'wk_parent');
  assert.deepEqual(v.dependsOn, ['wk_a', 'wk_b']);
});

test('createWork without parentId and dependsOn leaves them unset', T, () => {
  const deps = freshDeps();
  const id = createWork(deps, { title: 't', request: REQUEST, repoId: 'r', mode: 'request' });
  assert.equal(createdPayload(deps, id).parentId, undefined);
  assert.equal(loadWork(deps, id)!.parentId, undefined);
  assert.deepEqual(loadWork(deps, id)!.dependsOn ?? [], []);
  assert.equal(view(deps, id).parentId, undefined);
});

test('a small work without dependencies is queued without approval (baseline)', T, async () => {
  const deps = freshDeps();
  const id = createWork(deps, { title: 't', request: REQUEST, repoId: 'r', mode: 'request' });
  const w = await assess(deps, id, MANIFEST);
  assert.equal(w.plan?.needsApproval, false);
  assert.equal(w.status, 'queued');
});

test('a dependent work always needs plan approval and awaits it', T, async () => {
  const deps = freshDeps();
  const id = createWork(deps, { title: 't', request: REQUEST, repoId: 'r', mode: 'request', parentId: 'wk_parent', dependsOn: ['wk_a'] });
  const w = await assess(deps, id, MANIFEST);
  assert.equal(w.plan?.needsApproval, true);
  assert.equal(w.status, 'awaiting-approval');
});

// ── S2: approveSplit / declineSplit, unblocking, boot recovery, routes ──
type Deps = ReturnType<typeof freshDeps>;
const item = (key: string, dependsOn: string[] = []) => ({ key, title: `item ${key}`, request: REQUEST, dependsOn });
const evs = (deps: Deps, id: string) => [...deps.ledger.stream(workStream(id))];
const has = (deps: Deps, id: string, type: string) => evs(deps, id).some((e) => e.type === type);
const until = async (pred: () => boolean, what: string) => {
  for (const end = Date.now() + 5_000; !pred(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
};
const settle = () => new Promise((r) => setTimeout(r, 100));
const is409 = (e: any) => e?.status === 409;
const verified = (deps: Deps) => deps.ledger.append({ stream: 'env', type: 'env.manifest.verified', actor: 'factory', payload: { manifest: MANIFEST } });
/** A split-proposed parent with grants, so children await plan approval and are never dispatched. */
function proposed(deps: Deps, items: ReturnType<typeof item>[]) {
  const id = createWork(deps, { title: 'parent', request: REQUEST, repoId: 'r', mode: 'request', grants: ['docs/**'] });
  deps.ledger.append({ stream: workStream(id), type: 'work.split.needed', actor: 'agent:supervisor', payload: { score: 9 } });
  deps.ledger.append({ stream: workStream(id), type: 'work.split.proposed', actor: 'agent:supervisor', payload: { items } });
  return id;
}
function setup(items: ReturnType<typeof item>[]) {
  const deps = freshDeps(); verified(deps);
  const f = new Factory(deps); f.boot();
  return { deps, f, id: proposed(deps, items) };
}
const kids = (deps: Deps, id: string): Record<string, string> => Object.fromEntries((loadWork(deps, id)!.children ?? []).map((c) => [c.key, c.workId]));
const childCount = (deps: Deps, id: string) => deps.ledger.streamPrefix('work:').filter((e) => e.type === 'work.created' && e.payload.parentId === id).length;
const seq = (deps: Deps, id: string) => evs(deps, id).find((e) => e.type === 'work.created')!.seq;
const assessed = (deps: Deps, id: string) => !!loadWork(deps, id)?.plan;
const finish = (deps: Deps, id: string, status: string) => deps.ledger.append({ stream: workStream(id), type: 'work.finished', actor: 'factory', payload: { status } });
const supMsgs = (deps: Deps, id: string) => evs(deps, id).filter((e) => e.type === 'work.message' && e.actor === 'agent:supervisor').map((e) => String(e.payload.text));

test('AC1/AC2: approveSplit creates children in dependency order and marks the parent split', T, async () => {
  const { deps, f, id } = setup([item('b', ['a']), item('a')]);
  await f.approveSplit(id);
  const k = kids(deps, id);
  assert.deepEqual(Object.keys(k).sort(), ['a', 'b']);
  const listed = evs(deps, id).find((e) => e.type === 'work.split.approved')?.payload.children as { key: string }[];
  assert.deepEqual([...listed].sort((x, y) => x.key.localeCompare(y.key)), [{ key: 'a', workId: k.a }, { key: 'b', workId: k.b }]);
  assert.equal(childCount(deps, id), 2);
  const b = createdPayload(deps, k.b);
  assert.deepEqual([b.parentId, b.repoId, b.grants, b.mode, b.dependsOn], [id, 'r', ['docs/**'], 'request', [k.a]]);
  assert.equal(createdPayload(deps, k.a).parentId, id);
  assert.ok(seq(deps, k.a) < seq(deps, k.b), 'a dependency is created before its dependent');
  assert.equal(loadWork(deps, id)!.status, 'split');
  assert.deepEqual(view(deps, id).children, loadWork(deps, id)!.children);
  assert.equal(view(deps, id).status, 'split');
});

test('AC3: a second approveSplit is rejected with 409 and creates nothing', T, async () => {
  const { deps, f, id } = setup([item('a'), item('b', ['a'])]);
  await f.approveSplit(id);
  await assert.rejects(async () => f.approveSplit(id), is409);
  assert.equal(childCount(deps, id), 2);
  assert.equal(evs(deps, id).filter((e) => e.type === 'work.split.approved').length, 1);
});

test('AC4/AC12: declineSplit rejects the parent; approve/decline on a non-split-proposed work is a 409', T, async () => {
  const { deps, f, id } = setup([item('a'), item('b', ['a'])]);
  const scoping = createWork(deps, { title: 's', request: REQUEST, repoId: 'r', mode: 'request' });
  const before = evs(deps, scoping).length;
  await assert.rejects(async () => f.approveSplit(scoping), is409);
  await assert.rejects(async () => f.declineSplit(scoping), is409);
  assert.equal(evs(deps, scoping).length, before);
  await f.declineSplit(id);
  assert.equal(evs(deps, id).find((e) => e.type === 'work.rejected')?.payload.reason, 'split declined');
  assert.ok(supMsgs(deps, id).length > 0);
  assert.equal(loadWork(deps, id)!.status, 'rejected');
  assert.equal(view(deps, id).status, 'rejected');
  assert.equal(childCount(deps, id), 0);
  const after = evs(deps, id).length;
  await assert.rejects(async () => f.approveSplit(id), is409);
  await assert.rejects(async () => f.declineSplit(id), is409);
  assert.equal(evs(deps, id).length, after);
});

test('AC5/AC6/AC7: independent children are assessed; dependents stay blocked until every dependency is done', T, async () => {
  const { deps, f, id } = setup([item('a1'), item('a2'), item('b', ['a1', 'a2'])]);
  await f.approveSplit(id);
  const k = kids(deps, id);
  await until(() => assessed(deps, k.a1) && assessed(deps, k.a2), 'independent children assessed');
  assert.equal(has(deps, k.a1, 'work.blocked'), false);
  assert.deepEqual(evs(deps, k.b).find((e) => e.type === 'work.blocked')?.payload.on, [k.a1, k.a2]);
  assert.equal(loadWork(deps, k.b)!.status, 'blocked');
  assert.equal(loadWork(deps, k.b)!.plan, undefined);
  finish(deps, k.a1, 'done');
  await settle();
  assert.equal(loadWork(deps, k.b)!.status, 'blocked');
  finish(deps, k.a2, 'done');
  await until(() => assessed(deps, k.b), 'dependent assessed');
  assert.equal(loadWork(deps, k.b)!.plan!.needsApproval, true);
  assert.ok(supMsgs(deps, k.b).some((t) => /merge the PRs/i.test(t)));
  assert.equal(loadWork(deps, id)!.status, 'split');
});

test('AC9: a failed dependency leaves the child blocked and tells the operator which one', T, async () => {
  const { deps, f, id } = setup([item('a'), item('b', ['a'])]);
  await f.approveSplit(id);
  const k = kids(deps, id);
  const before = supMsgs(deps, k.b).length;
  finish(deps, k.a, 'failed');
  await until(() => supMsgs(deps, k.b).slice(before).some((t) => t.includes(k.a) || t.includes('item a')), 'failure notice');
  assert.equal(loadWork(deps, k.b)!.status, 'blocked');
  assert.equal(assessed(deps, k.b), false);
});

test('AC10/AC11: boot assesses blocked children whose dependencies are done and retries splitting works', T, async () => {
  const deps = freshDeps(); verified(deps);
  const block = (on: string) => { const c = createWork(deps, { title: 'c', request: REQUEST, repoId: 'r', mode: 'request', grants: ['docs/**'], dependsOn: [on] }); deps.ledger.append({ stream: workStream(c), type: 'work.blocked', actor: 'agent:supervisor', payload: { on: [on] } }); return c; };
  const done = createWork(deps, { title: 'a', request: REQUEST, repoId: 'r', mode: 'request' }); finish(deps, done, 'done');
  const pending = createWork(deps, { title: 'p', request: REQUEST, repoId: 'r', mode: 'request' });
  const ready = block(done), stuck = block(pending);
  const splitting = createWork(deps, { title: 'xl', request: REQUEST, repoId: 'r', mode: 'request' });
  deps.ledger.append({ stream: workStream(splitting), type: 'work.split.needed', actor: 'agent:supervisor', payload: { score: 9 } });
  new Factory(deps).boot();
  await until(() => assessed(deps, ready), 'boot recovery assessment');
  await until(() => has(deps, splitting, 'work.split.proposed') || has(deps, splitting, 'work.rejected'), 'split retried');
  assert.equal(loadWork(deps, stuck)!.status, 'blocked');
  assert.equal(assessed(deps, stuck), false);
});

test('AC13/AC14: approve-split and decline-split routes answer { ok: true } then 409', T, async () => {
  const { deps, f, id } = setup([item('a'), item('b', ['a'])]);
  const other = proposed(deps, [item('x')]), scoping = createWork(deps, { title: 's', request: REQUEST, repoId: 'r', mode: 'request' });
  const server = buildApp(f, deps.config);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  const call = (method: string, path: string, token?: string) => new Promise<{ status: number; json: any }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host: '127.0.0.1:0', 'content-type': 'application/json', ...(token ? { 'x-factory-token': token } : {}) } }, (res) => {
      let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : undefined }));
    });
    req.on('error', reject); req.end(method === 'GET' ? undefined : '{}');
  });
  try {
    const token = String((await call('GET', '/api/session')).json.token);
    assert.deepEqual((await call('POST', `/api/work/${id}/approve-split`, token)).json, { ok: true });
    assert.equal(childCount(deps, id), 2);
    assert.equal((await call('POST', `/api/work/${id}/approve-split`, token)).status, 409);
    assert.deepEqual((await call('POST', `/api/work/${other}/decline-split`, token)).json, { ok: true });
    assert.equal(evs(deps, other).find((e) => e.type === 'work.rejected')?.payload.reason, 'split declined');
    assert.equal(loadWork(deps, other)!.status, 'rejected');
    assert.equal((await call('POST', `/api/work/${scoping}/decline-split`, token)).status, 409);
  } finally { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); }
});
