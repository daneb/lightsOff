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
