import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { Driver, DriverRequest } from '../src/drivers/types.ts';
import { runStream } from '../src/agents/pipeline.ts';

const ROOT = join(import.meta.dirname, '..');
const T = { timeout: 90_000 };
const REQUEST = 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nNon-goals: transliteration.';
const ISSUE = { repo: 'acme/textkit', number: 12, url: 'https://github.com/acme/textkit/issues/12', authorAssociation: 'MEMBER', injection: [] };
const URL1 = 'https://github.com/acme/textkit/pull/7';
const pr = (over: object = {}) => ({ url: URL1, baseRefName: 'main', isCrossRepository: false, ...over });

// A stand-in for `gh`, first on PATH: it logs its arguments and answers `pr create` and `pr list` from files.
const bin = mkdtempSync(join(tmpdir(), 'lightsoff-gh-'));
writeFileSync(join(bin, 'gh'), `#!/bin/sh
echo "$1 $2" >> "${bin}/calls"
case "$1 $2" in
  "pr create") if [ -s "${bin}/create" ]; then cat "${bin}/create"; else echo "create refused" >&2; exit 1; fi ;;
  "pr list") cat "${bin}/list" ;;
  *) echo "not faked" >&2; exit 1 ;;
esac
`);
chmodSync(join(bin, 'gh'), 0o755);
process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
const gh = (create: string, list: unknown) => {
  writeFileSync(join(bin, 'create'), create);
  writeFileSync(join(bin, 'list'), typeof list === 'string' ? list : JSON.stringify(list));
  writeFileSync(join(bin, 'calls'), '');
};
const ghCalls = (name: string) => readFileSync(join(bin, 'calls'), 'utf8').split('\n').filter((l) => l === name).length;

/** Runs issue work on a pushable demo repo; `breakPush` and `breakFetch` point the push or the fetch at a folder that doesn't exist. */
async function setup(o: { breakPush?: boolean; breakFetch?: boolean; online: boolean }) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-push-')), repo = join(base, 'textkit'), home = join(base, '.factory');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const mirror = () => join(home, 'mirrors', readdirSync(join(home, 'mirrors')).find((d) => d.endsWith('.git'))!);
  const mock = new MockDriver(0);
  const driver: Driver = { name: 'mock', probe: () => mock.probe(), run: async (req: DriverRequest) => {
    if (o.breakPush && req.contract.role === 'security') execFileSync('git', ['-C', mirror(), 'config', 'remote.origin.pushurl', join(base, 'gone')]);
    return mock.run(req);
  } };
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.deps.online = async () => o.online;
  factory.boot();
  factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const m = factory.manifest()!;
  factory.manifest = () => ({ ...m, permissions: { ...m.permissions, push: true, openPr: 'draft' } });
  const fetchFrom = (where: string) => execFileSync('git', ['-C', mirror(), 'config', 'remote.origin.url', where]);
  if (o.breakFetch) fetchFrom(join(base, 'gone'));
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request', issue: ISSUE });
  const run = (n = 0) => factory.projector.state.runs[factory.projector.state.works[workId].runIds[n]];
  const events = (type: string, n = 0) => factory.deps.ledger.stream(runStream(run(n).id)).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);
  const mendPush = () => execFileSync('git', ['-C', mirror(), 'config', '--unset', 'remote.origin.pushurl']);
  const release = async (online: boolean) => { factory.deps.online = async () => online; assert.equal(factory.releaseQuotaHold(), true); };
  return { factory, workId, run, events, mirror, mendPush, breakFetch: () => fetchFrom(join(base, 'gone')), mendFetch: () => fetchFrom(repo), release };
}
const held = async (f: Factory) => { for (let i = 0; !f.quotaHold && i < 300; i++) await new Promise((r) => setTimeout(r, 50)); assert.ok(f.quotaHold, 'the factory pauses'); };

test('AC1: a failed push while online fails the run, names the branch and opens no PR', T, async () => {
  gh(URL1, []);
  const h = await setup({ breakPush: true, online: true });
  await h.factory.idle(60_000);
  const branch = `factory/${h.workId}/s1`;
  assert.deepEqual([h.run().status, h.factory.quotaHold, ghCalls('pr create')], ['failed', null, 0]);
  assert.equal(h.events('integration.push')[0].ok, false);
  assert.match(String(h.events('run.failed')[0].error), new RegExp(`could not push ${branch}`));
  assert.ok(String(h.events('run.failed')[0].error).includes(h.mirror()), 'says where the finished code is');
});
test('AC2: a failed push while offline pauses the factory, and the resumed run pushes without redoing the slice', T, async () => {
  gh(URL1, []);
  const h = await setup({ breakPush: true, online: false });
  await held(h.factory);
  assert.equal(h.factory.projector.state.works[h.workId].status, 'waiting-quota');
  h.mendPush();
  await h.release(true);
  await h.factory.idle(60_000);
  assert.deepEqual([h.run(1).status, h.events('integration.push', 1)[0].ok, h.events('integration.pr', 1)[0].url], ['completed', true, URL1]);
  assert.ok(!h.run(1).stages.some((s) => s.role === 'developer'), 'the finished slice is reused');
});
test('AC3: a PR that cannot be opened while offline pauses the factory', T, async () => {
  gh('', []);
  const h = await setup({ online: false });
  await held(h.factory);
  assert.deepEqual([h.events('integration.push')[0].ok, h.events('integration.pr')[0].ok, h.run().status], [true, false, 'interrupted']);
  await h.release(true);
  await h.factory.idle(60_000);
});
test('AC4: a PR that cannot be opened while online leaves the run completed', T, async () => {
  gh('', []);
  const h = await setup({ online: true });
  await h.factory.idle(60_000);
  assert.deepEqual([h.run().status, h.events('integration.pr')[0].ok, h.events('integration.pr')[0].url], ['completed', false, null]);
});
test('AC5: a PR left by an earlier attempt is used when creating one fails', T, async () => {
  gh('', [pr({ url: 'https://github.com/acme/textkit/pull/5', baseRefName: 'other' }), pr()]);
  const h = await setup({ online: false });
  await h.factory.idle(60_000);
  assert.deepEqual([h.run().status, h.events('integration.pr')[0].ok, h.events('integration.pr')[0].url], ['completed', true, URL1]);
  assert.deepEqual(h.events('run.integrated')[0].prUrls, [URL1]);
});
for (const [name, list] of [['from a fork', [pr({ isCrossRepository: true })]], ['of unknown origin', [pr({ isCrossRepository: undefined })]], ['into another base', [pr({ baseRefName: 'other' })]], ['in unreadable output', 'not json']] as const) {
  test(`AC6: a PR ${name} is never used`, T, async () => {
    gh('', list);
    const h = await setup({ online: true });
    await h.factory.idle(60_000);
    assert.deepEqual([h.run().status, h.events('integration.pr')[0].ok, h.events('run.integrated')[0].prUrls], ['completed', false, []]);
  });
}
test('AC7: when creating the PR works, no existing PR is looked up', T, async () => {
  gh(URL1, [pr({ url: 'https://github.com/acme/textkit/pull/5' })]);
  const h = await setup({ online: true });
  await h.factory.idle(60_000);
  assert.deepEqual([h.events('integration.pr')[0].url, ghCalls('pr list')], [URL1, 0]);
});
test('AC8: a run that cannot fetch the repo while offline pauses the factory, and the work completes after release', T, async () => {
  gh(URL1, []);
  const h = await setup({ breakFetch: true, online: false });
  await held(h.factory);
  assert.deepEqual([h.factory.projector.state.works[h.workId].status, h.factory.quotaHoldKind], ['waiting-quota', 'offline']);
  h.mendFetch();
  await h.release(true);
  await h.factory.idle(60_000);
  assert.deepEqual([h.factory.projector.state.works[h.workId].status, h.run(1).status], ['done', 'completed']);
});
test('AC9: a run that cannot fetch the repo while online fails with no hold', T, async () => {
  gh(URL1, []);
  const h = await setup({ breakFetch: true, online: true });
  await h.factory.idle(60_000);
  assert.deepEqual([h.factory.projector.state.works[h.workId].status, h.factory.quotaHold], ['failed', null]);
});
test('AC10: a resumed run that cannot fetch the repo while offline keeps the finished slice for the next one', T, async () => {
  gh(URL1, []);
  const h = await setup({ breakPush: true, online: false });
  await held(h.factory);
  h.mendPush();
  h.breakFetch();
  await h.release(false);
  await held(h.factory);
  assert.equal(h.factory.projector.state.works[h.workId].runIds.length, 2);
  h.mendFetch();
  await h.release(true);
  await h.factory.idle(60_000);
  assert.equal(h.run(2).status, 'completed');
  assert.ok(!h.run(2).stages.some((s) => ['spec-writer', 'developer'].includes(s.role)), 'the finished spec and slice are reused');
});
