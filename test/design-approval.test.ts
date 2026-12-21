import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, loadConfig, type FactoryConfig, type Track } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest } from '../src/drivers/types.ts';
import { runStream } from '../src/agents/pipeline.ts';
const T = { timeout: 180_000 };
type Gated = Factory & { approveDesign(runId: string, ok: boolean): void; resumeRun(runId: string): Promise<{ runId: string }> };
type Ev = { type: string; actor: string; payload: Record<string, unknown> };
const pipe = (c: FactoryConfig) => c.pipeline as { designApprovalFrom?: Track };
const gate = (t: Track) => (c: FactoryConfig) => { pipe(c).designApprovalFrom = t; };
/** Mock driver that records the architect's prompt and can return a design with `risks: []`. */
class ArchitectSpy extends MockDriver {
  prompts: string[] = []; readonly emptyRisks: boolean;
  constructor(emptyRisks = false) { super(0); this.emptyRisks = emptyRisks; }
  override async run(req: DriverRequest) {
    const res = await super.run(req);
    if (req.contract.role === 'architect') this.prompts.push(req.prompt);
    return req.contract.role === 'architect' && this.emptyRisks ? { ...res, output: { ...(res.output as object), risks: [] } } : res;
  }
}
async function setup(tweak: (c: FactoryConfig) => void = () => {}, driver: MockDriver = new MockDriver(0)) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-design-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  tweak(config); config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: driver })) as Gated;
  factory.boot(); factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  return { factory, config };
}
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.';
/** Track M (new dependency 1 + migration 2 + session 2), so the plan includes the architect. */
const M_REQUEST = `${REQUEST}\n\nThis adds a new dependency on zod and changes the database schema and the login session.`;
async function until(pred: () => boolean, what: string, ms = 60_000) {
  for (const end = Date.now() + ms; !pred(); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
}
const evs = (f: Factory, runId: string) => f.deps.ledger.stream(runStream(runId)) as unknown as Ev[];
const isDesign = (type: string) => (e: Ev) => e.type === type && e.payload.kind === 'design';
const isTestStage = (e: Ev) => e.type === 'stage.started' && e.payload.role === 'test-engineer';
const status = (f: Factory, runId: string) => f.projector.state.runs[runId]?.status ?? '';
const reason = (f: Factory, runId: string) => f.projector.state.runs[runId].haltReason ?? '';
const settle = (f: Factory, runId: string) => until(() => ['awaiting-approval', 'completed', 'failed', 'halted'].includes(status(f, runId)), 'run to pause or finish');
async function dispatch(factory: Factory, request = M_REQUEST) {
  const workId = await factory.submitWork({ title: 'slugify', request, mode: 'request' });
  const work = () => factory.projector.state.works[workId];
  await until(() => work()?.status === 'awaiting-approval' || (work()?.runIds.length ?? 0) > 0, 'plan');
  if (!work().runIds.length) factory.approvePlan(workId);
  await until(() => work().runIds.length > 0, 'dispatch');
  await settle(factory, work().runIds[0]);
  return { workId, runId: work().runIds[0] };
}
test('AC5: designApprovalFrom defaults to L', () => {
  assert.equal(pipe(DEFAULT_CONFIG).designApprovalFrom, 'L');
  assert.equal(pipe(loadConfig(mkdtempSync(join(tmpdir(), 'lightsoff-cfg-')))).designApprovalFrom, 'L');
});
test('AC1/AC18: a gated M-track run pauses for design after the architect, and a restart abandons it as active', T, async () => {
  const { factory, config } = await setup(gate('M'));
  const { runId } = await dispatch(factory);
  assert.equal(status(factory, runId), 'awaiting-approval');
  assert.equal(typeof evs(factory, runId).find(isDesign('run.awaiting-approval'))?.payload.design, 'object');
  assert.ok(!evs(factory, runId).some(isTestStage));
  const restarted = new Factory(createDeps(config, { mock: new MockDriver(0) })); restarted.boot();
  assert.ok(evs(restarted, runId).some((e) => e.type === 'run.abandoned'));
});
test('AC2: approving the design sets the run running again, before the slices, and it completes', T, async () => {
  const { factory } = await setup(gate('M'));
  const { runId } = await dispatch(factory);
  let atApproval = '';
  factory.deps.ledger.subscribe((e) => { if (isDesign('run.approved')(e as unknown as Ev)) atApproval = status(factory, runId); });
  factory.approveDesign(runId, true); await factory.idle();
  const all = evs(factory, runId);
  const i = all.findIndex(isDesign('run.approved'));
  assert.ok(i > all.findIndex(isDesign('run.awaiting-approval')) && i < all.findIndex(isTestStage), all.map((e) => e.type).join());
  assert.equal(all[i].actor, 'user');
  assert.equal(atApproval, 'running');
  assert.equal(status(factory, runId), 'completed', reason(factory, runId));
});
test('AC3: declining the design fails the run without slices or integration', T, async () => {
  const { factory } = await setup(gate('M'));
  const { runId } = await dispatch(factory);
  factory.approveDesign(runId, false); await factory.idle();
  const all = evs(factory, runId);
  assert.equal(all.find(isDesign('run.declined'))?.actor, 'user');
  assert.equal(status(factory, runId), 'failed');
  assert.match(reason(factory, runId), /design declined/);
  assert.ok(!all.some((e) => isTestStage(e) || e.type === 'slice.completed' || (e.type === 'run.integrated' && e.payload.pushed === true)));
});
test('AC7: only a gated run asks the architect for a STRIDE threat model in risks', T, async () => {
  const [gated, open] = [new ArchitectSpy(), new ArchitectSpy()];
  await dispatch((await setup(gate('M'), gated)).factory);
  await dispatch((await setup(() => {}, open)).factory);
  assert.match(gated.prompts[0], /threat model[\s\S]*risks|risks[\s\S]*threat model/i);
  assert.match(gated.prompts[0], /STRIDE/);
  assert.doesNotMatch(open.prompts[0], /STRIDE/);
});
test('AC8: empty risks fails a gated design stage with the threat-model message', T, async () => {
  const { factory } = await setup(gate('M'), new ArchitectSpy(true));
  const { runId } = await dispatch(factory); await factory.idle();
  assert.equal(status(factory, runId), 'failed');
  assert.match(reason(factory, runId), /design has no threat model \(risks is empty\)/);
  assert.ok(!evs(factory, runId).some((e) => isDesign('run.awaiting-approval')(e) || isTestStage(e)));
});
test('AC4/AC9: with the default config an M-track run is not paused for design and empty risks is accepted', T, async () => {
  const { factory } = await setup(() => {}, new ArchitectSpy(true));
  const { runId } = await dispatch(factory); await factory.idle();
  assert.ok(!evs(factory, runId).some(isDesign('run.awaiting-approval')));
  assert.equal(status(factory, runId), 'completed', reason(factory, runId));
});
test('AC6/AC10/AC11: no design pause below M; approveDesign throws 409 with nothing pending and leaves a PR pause alone', T, async () => {
  const { factory } = await setup(gate('S'));
  const v = factory.deps.ledger.stream('env').filter((e) => e.type === 'env.manifest.verified').at(-1)!;
  const m = v.payload.manifest as { permissions: Record<string, unknown> }, manifest = { ...m, permissions: { ...m.permissions, push: true, openPr: 'none' } };
  factory.deps.ledger.append({ stream: 'env', type: 'env.manifest.verified', actor: 'agent:analyst', payload: { ...v.payload, manifest } });
  const { runId } = await dispatch(factory, REQUEST);
  assert.ok(!evs(factory, runId).some(isDesign('run.awaiting-approval')));
  assert.ok(evs(factory, runId).some((e) => e.type === 'run.awaiting-approval' && e.payload.kind === 'pr'));
  const count = factory.deps.ledger.all().length;
  for (const id of ['run_unknown', runId]) assert.throws(() => factory.approveDesign(id, true), (e: { status?: number }) => e.status === 409);
  assert.equal(factory.deps.ledger.all().length, count);
  assert.equal(status(factory, runId), 'awaiting-approval');
  factory.approvePr(runId, false); await factory.idle();
});
test('AC16/AC17: a resumed run asks for design approval again only if none was recorded', T, async () => {
  const { factory } = await setup(gate('M'));
  const { workId, runId: done } = await dispatch(factory);
  factory.approveDesign(done, true); await factory.idle();
  const append = (stream: string, type: string, actor: string, payload: Record<string, unknown>) => factory.deps.ledger.append({ stream, type, actor, payload });
  const copy = (id: string, keepApproval: boolean) => {
    const src = evs(factory, done);
    const last = Math.max(src.findIndex((e) => e.type === 'run.slices'), keepApproval ? src.findIndex(isDesign('run.approved')) : -1);
    append(`work:${workId}`, 'work.dispatched', 'agent:supervisor', { runId: id });
    for (const e of src.slice(0, last + 1).filter((x) => keepApproval || !isDesign('run.approved')(x))) append(runStream(id), e.type, e.actor, e.payload);
    append(runStream(id), 'run.abandoned', 'factory', { reason: 'factory restarted during run' });
    append(`work:${workId}`, 'work.finished', 'factory', { status: 'failed', runId: id });
    return id;
  };
  const approved = (await factory.resumeRun(copy('run_designresume1', true))).runId; await factory.idle();
  assert.ok(!evs(factory, approved).some(isDesign('run.awaiting-approval')) && evs(factory, approved).some(isTestStage));
  const unapproved = (await factory.resumeRun(copy('run_designresume2', false))).runId;
  await settle(factory, unapproved);
  assert.equal(typeof evs(factory, unapproved).find(isDesign('run.awaiting-approval'))?.payload.design, 'object');
  assert.ok(!evs(factory, unapproved).some(isTestStage));
});

test('cancelling a run paused for design approval ends it and releases the pending approval', T, async () => {
  const { factory } = await setup(gate('M'));
  const { runId } = await dispatch(factory);
  assert.ok(evs(factory, runId).some(isDesign('run.awaiting-approval')), 'precondition: paused for design');
  (factory as Gated & { cancelRun(id: string, reason?: string): unknown }).cancelRun(runId, 'wrong design');
  await factory.idle();
  const all = evs(factory, runId);
  assert.ok(all.some((e) => e.type === 'run.cancelled'));
  assert.ok(!all.some((e) => isDesign('run.approved')(e) || isDesign('run.declined')(e) || isTestStage(e)), all.map((e) => e.type).join());
  assert.notEqual(status(factory, runId), 'awaiting-approval');
  assert.throws(() => factory.approveDesign(runId, true), (e: { status?: number }) => e.status === 409);
});
