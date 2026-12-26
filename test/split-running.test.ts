import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWork, workStream } from '../src/agents/supervisor.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';
import type { Slice } from '../src/contracts/schemas.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { proposeSplit } from '../src/agents/splitter.ts';
const T = { timeout: 90_000 };
const XL = (mark: string) => `Add a slugify(text) function so consumers stop re-implementing URL slugs (${mark}).\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.\n\nThis changes the login session, the encryption of stored data, payment billing, a database migration and admin permissions. It also adds a new dependency on zod.`;
const s = (id: string, dependsOn: string[] = []): Slice => ({ id, title: `T${id}`, acceptanceCriteria: [`${id}-ac`], sourcePaths: [`src/${id}.ts`], testPaths: ['test/**'], estimatedLines: 40, dependsOn });
class Gate extends MockDriver {
  calls: string[] = []; fail = false; #open = false; #waiting: (() => void)[] = []; constructor() { super(0); }
  override async run(req: DriverRequest): Promise<DriverResult> {
    if (req.contract.role !== 'architect') return super.run(req);
    this.calls.push(req.prompt);
    if (!this.#open) await new Promise<void>((r) => this.#waiting.push(r));
    if (this.fail) return { ok: false, error: 'boom', rawText: '', usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 } };
    const res = await super.run(req);
    return { ...res, output: { ...(res.output as object), slices: [s('s1'), s('s2', ['s1'])] } };
  }
  release() { this.#open = true; this.#waiting.splice(0).forEach((r) => r()); }
}
function tinyRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'lightsoff-run-repo-'));
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { stdio: 'ignore' });
  git('init', '-q'); writeFileSync(join(dir, 'README.md'), '# r\n'); git('add', '.'); git('commit', '-qm', 'init'); return dir;
}
const manifest = (location: string) => ({ driver: { name: 'mock', ssoConfirmed: true }, repos: [{ id: 'r', name: 'r', location, testCommand: 'npm test' }], credentials: [],
  permissions: { push: false, openPr: 'none', branchPrefix: 'factory/' }, constraints: { maxChangedLines: 200, maxFiles: 8 }, notes: [] }) as any;
function setup(withManifest = true) {
  const config = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-run-')), '.factory') }) as any;
  const gate = new Gate(), deps = createDeps(config, { mock: gate }), m = manifest(tinyRepo());
  if (withManifest) deps.ledger.append({ stream: 'env', type: 'env.manifest.verified', actor: 'factory', payload: { manifest: m } });
  return { deps, gate, m, f: new Factory(deps) };
}
type Deps = ReturnType<typeof setup>['deps'];
const evs = (deps: Deps, id: string) => [...deps.ledger.stream(workStream(id))];
const has = (deps: Deps, id: string, type: string) => evs(deps, id).some((e) => e.type === type);
const ended = (deps: Deps, id: string) => has(deps, id, 'work.split.proposed') || has(deps, id, 'work.rejected');
const callsFor = (gate: Gate, mark: string) => gate.calls.filter((p) => p.includes(mark)).length;
const until = async (pred: () => boolean, what: string) => { for (const end = Date.now() + 30_000; !pred(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error(`timeout waiting for ${what}`); };
const settle = () => new Promise((r) => setTimeout(r, 150));
const is409 = (e: any) => e?.status === 409 && /architect is still proposing a split/i.test(String(e?.message));
const rejection = (deps: Deps, id: string) => String(evs(deps, id).find((e) => e.type === 'work.rejected')?.payload.reason ?? '');
async function splitting(mark: string) {
  const ctx = setup(); ctx.f.boot();
  const id = await ctx.f.submitWork({ title: mark, request: XL(mark), repoId: 'r', mode: 'request' });
  await until(() => callsFor(ctx.gate, mark) === 1, `architect call for ${mark}`);
  return { ...ctx, id };
}
const newWork = (deps: Deps) => createWork(deps, { title: 'x', request: XL('x'), repoId: 'r', mode: 'request' });
const splitNeeded = (deps: Deps, id = newWork(deps)) => { deps.ledger.append({ stream: workStream(id), type: 'work.split.needed', actor: 'agent:supervisor', payload: { score: 9 } }); return id; };
const assertSetupRejection = (deps: Deps, gate: Gate, id: string) => {
  assert.match(rejection(deps, id), /no verified environment/i);
  assert.ok(evs(deps, id).some((e) => e.type === 'work.message' && e.actor === 'agent:supervisor' && /Setup/.test(String(e.payload.text)) && /reply/i.test(String(e.payload.text))));
  assert.equal(gate.calls.length, 0);
};
test('AC1: one split per work item at a time, other items split in parallel, and A splits again after its split ends', T, async () => {
  const { deps, gate, f, id: a } = await splitting('alpha');
  await f.submitWork({ title: 'beta', request: XL('beta'), repoId: 'r', mode: 'request' });
  await until(() => callsFor(gate, 'beta') === 1, 'architect call for B');
  await f.reply(a, 'More detail on alpha.').catch(() => undefined);
  await settle();
  assert.equal(callsFor(gate, 'alpha'), 1);
  gate.release(); await until(() => ended(deps, a), 'A split ended');
  await f.idle(30_000);
  await f.reply(a, 'Please split it again.');
  await until(() => callsFor(gate, 'alpha') === 2, 'second architect call for A');
  await f.idle(30_000);
});
test('AC1-failure: after a failed split the item is no longer in progress and can split again', T, async () => {
  const { deps, gate, f, id } = await splitting('alpha');
  gate.fail = true;
  await assert.rejects(f.reply(id, 'too early'), is409);
  gate.release(); await until(() => has(deps, id, 'work.rejected'), 'work.rejected');
  await f.idle(30_000); gate.fail = false;
  await f.reply(id, 'Please try the split again.');
  await until(() => callsFor(gate, 'alpha') === 2, 'new architect call');
  await f.idle(30_000);
});
test('AC2: reply, draftSpec and acceptSpec are refused with 409 while a split is in progress and record nothing', T, async () => {
  const { deps, gate, f, id } = await splitting('alpha');
  const before = evs(deps, id).length;
  await assert.rejects(f.reply(id, 'more'), is409);
  await assert.rejects(f.draftSpec(id), is409);
  await assert.rejects(f.acceptSpec(id), is409);
  assert.equal(evs(deps, id).length, before);
  gate.release(); await f.idle(30_000);
});
test('AC2-after: reply, draftSpec and acceptSpec are not refused once the split has ended', T, async () => {
  const { deps, gate, f, id } = await splitting('alpha');
  gate.release(); await until(() => ended(deps, id), 'split ended');
  await f.idle(30_000);
  await f.draftSpec(id); await f.acceptSpec(id);
  await f.idle(30_000);
  await f.reply(id, 'One more detail.');
  await f.idle(30_000);
});
test('AC3: a rejected proposeSplit is logged with the work id, raises no unhandled rejection, and frees the item', T, async (t) => {
  const { deps, gate, f, id } = await splitting('alpha');
  const unhandled: unknown[] = [], onUnhandled = (r: unknown) => { unhandled.push(r); }; process.on('unhandledRejection', onUnhandled);
  const error = t.mock.method(console, 'error', () => undefined);
  const append = deps.ledger.append.bind(deps.ledger);
  deps.ledger.append = ((e: { type: string }) => { if (['work.split.proposed', 'work.rejected'].includes(e.type)) throw new Error('disk full'); return append(e as any); }) as any;
  const logged = () => error.mock.calls.some((c) => c.arguments.map(String).join(' ').includes(id));
  gate.release(); await until(logged, 'console.error to name the work id');
  await settle(); // time for an unhandled rejection to show
  deps.ledger.append = append; process.off('unhandledRejection', onUnhandled);
  assert.deepEqual(unhandled, []);
  await f.reply(id, 'Please try the split again.');
  await until(() => callsFor(gate, 'alpha') === 2, 'new architect call');
  await f.idle(30_000);
});
test('AC4: proposeSplit with a manifest without repos records a rejection, calls no architect, and resolves', T, async () => {
  const { deps, gate, m } = setup();
  const id = newWork(deps);
  await proposeSplit(deps, id, { ...m, repos: [] });
  assert.match(rejection(deps, id), /\S/);
  assert.doesNotMatch(rejection(deps, id), /Cannot read properties|undefined/);
  assert.equal(gate.calls.length, 0);
});
test('AC5: idle() stays pending while a split is in progress and resolves after it ends', T, async () => {
  const { deps, gate, f, id } = await splitting('alpha');
  let state = 'pending'; const idle = f.idle(30_000).then(() => { state = 'resolved'; });
  await settle();
  assert.equal(state, 'pending');
  gate.release(); await idle;
  assert.ok(ended(deps, id));
});
test('AC6-boot: a splitting work with no verified manifest is rejected on boot with a Setup message', T, async () => {
  const { deps, gate, f } = setup(false);
  const id = splitNeeded(deps);
  f.boot(); await until(() => has(deps, id, 'work.rejected'), 'work.rejected');
  await settle();
  assertSetupRejection(deps, gate, id);
});
test('AC6-reply: a reply that leaves the work splitting with no verified manifest rejects it with a Setup message', T, async () => {
  const { deps, gate, f } = setup(false);
  f.boot();
  const id = splitNeeded(deps);
  await f.reply(id, 'Any update?');
  await until(() => has(deps, id, 'work.rejected'), 'work.rejected');
  await settle();
  assertSetupRejection(deps, gate, id);
});
test('AC1-race: replies sent before the split starts each assess the work, but only one architect call is made', T, async () => {
  const { deps, gate, f } = setup(); f.boot();
  const id = newWork(deps);
  // Neither reply is refused: no split is in progress yet, so both assessments end in `splitting`.
  await Promise.all([f.reply(id, 'First detail.'), f.reply(id, 'Second detail.')]);
  await until(() => gate.calls.length > 0, 'architect call');
  await settle();
  assert.equal(evs(deps, id).filter((e) => e.type === 'work.split.needed').length, 2);
  assert.equal(gate.calls.length, 1);
  gate.release(); await f.idle(30_000);
});
