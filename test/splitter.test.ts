import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';
import type { Slice, Spec } from '../src/contracts/schemas.ts';
import { acceptSpec, assess, createWork, loadWork, workStream } from '../src/agents/supervisor.ts';
import { proposeSplit } from '../src/agents/splitter.ts';
const T = { timeout: 30_000 };
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.';
const RISKS = 'This changes the login session, the encryption of stored data, payment billing, a database migration and admin permissions. It also adds a new dependency on zod.';
const XL = `${REQUEST}\n\n${RISKS}`;
const s = (id: string, title: string, dependsOn: string[] = [], estimatedLines = 40): Slice => ({ id, title, acceptanceCriteria: [`${id}-ac`], sourcePaths: [`src/${id}.ts`], testPaths: ['test/**'], estimatedLines, dependsOn });
const THREE = [s('s1', 'Alpha'), s('s2', 'Beta'), s('s3', 'Gamma', ['s1'])];
type Item = { key: string; request: string; dependsOn: string[] };
type Ev = { type: string; payload: Record<string, any> };
class Stub extends MockDriver {
  prompts: string[] = [];
  slices: Slice[] | 'fail' = THREE;
  constructor() { super(0); }
  override async run(req: DriverRequest): Promise<DriverResult> {
    if (req.contract.role !== 'architect') return super.run(req);
    this.prompts.push(req.prompt);
    if (this.slices === 'fail') return { ok: false, error: 'boom', rawText: '', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 } };
    const res = await super.run(req);
    return { ...res, output: { ...(res.output as object), slices: this.slices } };
  }
}
async function setup(slices: Slice[] | 'fail' = THREE) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-split-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const stub = new Stub(); stub.slices = slices;
  const f = new Factory(createDeps(config, { mock: stub }));
  f.boot(); f.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await f.setupAnswer(a);
  const limit = 3 * Math.min(f.manifest()!.constraints.maxChangedLines, config.budgets.maxChangedLines);
  return { f, stub, limit };
}
const events = (f: Factory, id: string) => f.deps.ledger.stream(workStream(id)) as unknown as Ev[];
const types = (f: Factory, id: string) => events(f, id).map((e) => e.type);
const proposed = (f: Factory, id: string) => events(f, id).find((e) => e.type === 'work.split.proposed')?.payload.items as Item[];
const rejection = (f: Factory, id: string) => String(events(f, id).find((e) => e.type === 'work.rejected')?.payload.reason ?? '');
async function split(f: Factory, title = 'Checkout') {
  const id = createWork(f.deps, { title, request: XL, mode: 'request' });
  const w = await assess(f.deps, id, f.manifest());
  await proposeSplit(f.deps, id, f.manifest()!);
  return { id, w };
}
async function until(pred: () => boolean, what: string, ms = 15_000) {
  for (const end = Date.now() + ms; !pred(); await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
}
test('AC1: an XL request submitted to the factory gets a split proposal of 3 items, not a rejection', T, async () => {
  const { f } = await setup();
  const id = await f.submitWork({ title: 'Checkout', request: XL, mode: 'request' });
  await until(() => types(f, id).includes('work.split.proposed') || types(f, id).includes('work.rejected'), 'split outcome');
  const t = types(f, id), view = f.projector.state.works[id] as unknown as { status: string; split?: { items: Item[] } };
  assert.ok(t.includes('work.split.needed') && t.indexOf('work.split.needed') < t.indexOf('work.split.proposed'), t.join(','));
  assert.equal(t.includes('work.rejected'), false);
  assert.equal(proposed(f, id).length, 3);
  assert.equal(view.status, 'split-proposed');
  assert.equal(loadWork(f.deps, id)!.status, 'split-proposed');
  assert.deepEqual(view.split?.items, proposed(f, id));
  assert.deepEqual((loadWork(f.deps, id) as unknown as { split?: { items: Item[] } }).split?.items, proposed(f, id));
});
test('AC1, AC2: assess returns splitting, and item keys and dependsOn keep the architect slice ids', T, async () => {
  const { f } = await setup();
  const { id, w } = await split(f);
  assert.equal(w.status, 'splitting');
  assert.deepEqual(proposed(f, id).map((i) => i.key), ['s1', 's2', 's3']);
  assert.deepEqual(proposed(f, id)[2]!.dependsOn, ['s1']);
});
const seven = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((x) => s(x, x.toUpperCase()));
const REJECTIONS: [string, Slice[], RegExp][] = [
  ['AC3: 1 item (fewer than 2)', [s('s1', 'Alpha')], /\b1\b/],
  ['AC4: 7 items (more than 6)', seven, /\b7\b/],
  ['AC5: an unknown dependsOn id', [s('s1', 'Alpha'), s('s2', 'Beta', ['ghost'])], /ghost/],
  ['AC6: a dependency cycle', [s('sa', 'Alpha', ['sb']), s('sb', 'Beta', ['sa'])], /cycl/i],
  ['AC7: duplicate ids', [s('dup', 'Alpha'), s('dup', 'Beta')], /dup/],
  ['AC8: an item over 3 × maxChangedLines', [s('s1', 'Alpha'), s('huge', 'Beta', [], 10_000_000)], /huge|Beta/],
];
for (const [name, slices, reason] of REJECTIONS) {
  test(`${name} is rejected with a reason naming it and no split proposal`, T, async () => {
    const { f } = await setup(slices);
    const { id } = await split(f);
    assert.match(rejection(f, id), reason);
    assert.equal(types(f, id).includes('work.split.proposed'), false);
    assert.equal(loadWork(f.deps, id)!.status, 'rejected');
    assert.match(f.projector.state.works[id].messages.at(-1)!.text, /couldn't propose a split: .*Please split it/);
  });
}
test('AC9: an architect failure is rejected with the split message plus the failure reason', T, async () => {
  const { f } = await setup('fail');
  const { id } = await split(f);
  assert.match(rejection(f, id), /XL: split into smaller work items/);
  assert.match(rejection(f, id), /boom/);
  assert.equal(types(f, id).includes('work.split.proposed'), false);
});
test('AC10: item requests are deterministic, numbered, and list ACs, files and what they build on', T, async () => {
  const { f } = await setup([s('s1', 'Alpha'), s('s2', 'Beta'), s('s3', 'Gamma', ['s1', 's2'])]);
  const a = await split(f), b = await split(f);
  const [first, , third] = proposed(f, a.id);
  assert.ok(third!.request.startsWith('Part 3 of 3 of'), third!.request);
  assert.ok(third!.request.includes('Checkout') && third!.request.includes('s3-ac') && third!.request.includes('src/s3.ts'), third!.request);
  assert.match(third!.request, /Builds on:.*Alpha.*Beta/);
  assert.equal(first!.request.includes('Builds on:'), false);
  assert.deepEqual(proposed(f, b.id).map((i) => i.request), proposed(f, a.id).map((i) => i.request));
});
test('AC11: spec AC ids in a slice are expanded to the spec acceptance criteria text', T, async () => {
  const spec: Spec = { title: 'Checkout', problem: RISKS, goals: ['ship checkout'], nonGoals: ['refund UI'], constraints: [], assumptions: [], openQuestions: [], acceptanceCriteria: [{ id: 'AC1', scenario: 'Receipt', given: 'a paid cart', when: 'payment succeeds', then: 'a receipt is emailed to the buyer' }] };
  const { f } = await setup([{ ...s('s1', 'Alpha'), acceptanceCriteria: ['AC1'] }, s('s2', 'Beta')]);
  const id = createWork(f.deps, { title: 'Checkout', request: XL, mode: 'request' });
  f.deps.ledger.append({ stream: workStream(id), type: 'work.spec.drafted', actor: 'agent:spec-writer', payload: { spec } });
  acceptSpec(f.deps, id);
  await assess(f.deps, id, f.manifest());
  await proposeSplit(f.deps, id, f.manifest()!);
  assert.match(proposed(f, id)?.[0]?.request ?? '', /a receipt is emailed to the buyer/);
});
test('AC12, AC13: the architect task states 2 to 6 items and the per-item limit; a split message awaits a decision', T, async () => {
  const { f, stub, limit } = await setup();
  const { id } = await split(f);
  assert.match(stub.prompts[0] ?? '', /2\s*(to|-|–)\s*6/);
  assert.ok(stub.prompts[0]!.includes(String(limit)), `limit ${limit}`);
  assert.ok(['# Specification', '# Repository file map', '# Repository profile'].every((h) => stub.prompts[0]!.includes(h)));
  const msg = f.projector.state.works[id]!.messages.find((m) => m.kind === 'split')?.text ?? '';
  assert.ok(msg.indexOf('Alpha') >= 0 && msg.indexOf('Alpha') < msg.indexOf('Beta') && msg.indexOf('Beta') < msg.indexOf('Gamma'), msg);
  assert.match(msg, /builds on/i);
  assert.match(msg, /decision|decide/i);
});
test('AC14: a below-XL request gets the plan proposal flow with no split events and no architect call', T, async () => {
  const { f, stub } = await setup();
  const id = await f.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await until(() => types(f, id).includes('work.plan.proposed'), 'plan');
  const t = types(f, id);
  assert.ok(t.indexOf('work.complexity.assessed') < t.indexOf('work.plan.proposed'), t.join(','));
  assert.equal(t.some((x) => x.startsWith('work.split.')), false);
  assert.equal(stub.prompts.length, 0);
  await f.idle(15_000);
});
