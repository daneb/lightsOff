import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { inlineCode } from '../src/agents/markdown.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

const ROOT = join(import.meta.dirname, '..');
const T = { timeout: 120_000 };
const REQUEST = 'Add a slugify(text) function so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nNon-goals: transliteration. Constraint: no new dependencies.';
const ISSUE = { repo: 'acme/textkit', number: 12, url: 'https://github.com/acme/textkit/issues/12', authorAssociation: 'MEMBER', injection: [] };
const GITHUB = 'https://github.com/acme/textkit.git';
const URL1 = 'https://github.com/acme/textkit/pull/7';
const FEEDBACK = '# Review feedback to address';
const TEST = 'test/slugify.test.js', MORE = 'test/more.test.js';
const CONCERNS = ['CONCERN-1: AC3 says "a-b" but the test expects "a--b"', 'CONCERN-2: the error type contradicts AC4'];
const NOTES = ['ANSWER: both tests contradicted the criteria; corrected their expected values'];
const REASON = 'tests changed after the developer reported a problem with them, in 1 slice(s)';
const RESUMED = 'resumed run: reused slices were checked in an earlier run';
const NOTICE = [
  '> [!WARNING]',
  "> **Tests were changed after the developer reported a problem with them.** Check that every acceptance criterion is met. Merging this doesn't close any issue.",
  '>', "> The test engineer's answer for slice `S1`:", '>', `> - ${inlineCode(NOTES[0])}`,
].join('\n');

// A stand-in for `gh`, first on PATH: it logs every call, saves the body of `pr create`, passes `pr checks` and prints `[]` otherwise.
const bin = mkdtempSync(join(tmpdir(), 'lightsoff-gh-'));
writeFileSync(join(bin, 'gh'), `#!/bin/sh
echo "$1 $2" >> "${bin}/calls"
case "$1 $2" in
  "pr create") while [ $# -gt 0 ]; do if [ "$1" = "--body" ]; then printf '%s' "$2" > "${bin}/body"; printf '%s\\0' "$2" >> "${bin}/bodies"; fi; shift; done; echo "${URL1}" ;;
  "pr checks") echo '[{"name":"test","bucket":"pass"}]' ;;
  *) echo '[]' ;;
esac
`);
chmodSync(join(bin, 'gh'), 0o755);
process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;

const isWrong = (cwd: string) => existsSync(join(cwd, TEST)) && /a--b|RangeError/.test(readFileSync(join(cwd, TEST), 'utf8'));
const edit = (file: string, from: string, to: string) => writeFileSync(file, readFileSync(file, 'utf8').replace(from, to));
const done = (output: unknown): DriverResult => ({ ok: true, output, rawText: JSON.stringify(output), usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 1 } });

/** As `ObjectionDriver`: when `wrong`, the first tests are wrong, the developer objects and the test engineer corrects them. */
class CorrectionDriver extends MockDriver {
  security = 0;
  readonly o: { wrong: boolean; two?: boolean; notes?: string[]; breakPush: () => void };
  constructor(o: { wrong: boolean; two?: boolean; notes?: string[]; breakPush: () => void }) { super(0); this.o = o; }
  override async run(req: DriverRequest): Promise<DriverResult> {
    const role = req.contract.role, file = join(req.cwd, TEST);
    if (role === 'security' && this.security++ === 0) this.o.breakPush();
    if (role === 'test-engineer' && req.prompt.includes(FEEDBACK)) {
      edit(file, "'a--b'", "'a-b'"); edit(file, 'RangeError', 'TypeError'); appendFileSync(file, '// corrected\n');
      return done({ testsAdded: [{ file: TEST, name: 'collapses and trims separators', coversAc: 'AC3' }], expectedFailureReason: 'none', notes: this.o.notes ?? NOTES });
    }
    if ([MORE, 'src/more.js'].some((f) => req.contract.fs.write.includes(f))) return this.second(req.cwd, role);
    const out = await super.run(req);
    if (role === 'architect' && this.o.two) {
      const d = out.output as { slices: object[] };
      d.slices.push({ ...d.slices[0], id: 'S2', title: 'more', sourcePaths: ['src/more.js'], testPaths: [MORE] });
    }
    if (role === 'test-engineer' && this.o.wrong) { edit(file, "'a-b'", "'a--b'"); edit(file, 'TypeError', 'RangeError'); }
    if (role !== 'developer') return out;
    return done({ ...(out.output as object), concerns: isWrong(req.cwd) ? CONCERNS : [] });
  }
  /** The second slice: its own file and test, nothing to correct. */
  second(cwd: string, role: string): DriverResult {
    if (role === 'developer') writeFileSync(join(cwd, 'src/more.js'), 'export const more = 1;\n');
    else writeFileSync(join(cwd, MORE), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { more } from '../src/more.js';\ntest('more', () => assert.equal(more, 1));\n");
    return done(role === 'developer' ? { summary: 'more', filesChanged: ['src/more.js'], concerns: [], followUps: [] }
      : { testsAdded: [{ file: MORE, name: 'more', coversAc: 'AC1' }], expectedFailureReason: 'src/more.js is missing', notes: [] });
  }
}

/** Issue work on a demo repo that git reads as GitHub; `breakPush` fails the first push while offline, then resumes. */
async function setup(o: { wrong: boolean; breakPush?: boolean; two?: boolean; notes?: string[] }) {
  writeFileSync(join(bin, 'calls'), ''); writeFileSync(join(bin, 'body'), ''); writeFileSync(join(bin, 'bodies'), '');
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-corr-')), repo = join(base, 'textkit'), home = join(base, '.factory');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const mirror = () => join(home, 'mirrors', readdirSync(join(home, 'mirrors')).find((d) => d.endsWith('.git'))!);
  const driver = new CorrectionDriver({ wrong: o.wrong, two: o.two, notes: o.notes, breakPush: () => { if (o.breakPush) execFileSync('git', ['-C', mirror(), 'config', 'remote.origin.pushurl', join(base, 'gone')]); } });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.deps.online = async () => !o.breakPush;
  factory.boot();
  factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = `url.${repo}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = GITHUB;
  const m = factory.manifest()!;
  factory.manifest = () => ({ ...m, repos: m.repos.map((r) => ({ ...r, location: GITHUB })), permissions: { ...m.permissions, push: true, openPr: 'draft' } });
  const workId = await factory.submitWork({ title: 'slugify', request: o.two ? `${REQUEST}\n\nThis adds a new dependency on zod and changes the database schema and the login session.` : REQUEST, mode: 'request', issue: ISSUE });
  if (o.two) {
    for (let i = 0; factory.projector.state.works[workId]?.status !== 'awaiting-approval' && i < 600; i++) await new Promise((r) => setTimeout(r, 50));
    factory.approvePlan(workId); // two slices need track M
  }
  if (o.breakPush) {
    for (let i = 0; !factory.quotaHold && i < 600; i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(factory.quotaHold, 'the offline push failure pauses the factory');
    execFileSync('git', ['-C', mirror(), 'config', '--unset', 'remote.origin.pushurl']);
    factory.deps.online = async () => true;
    assert.equal(factory.releaseQuotaHold(), true);
  }
  await factory.idle(60_000);
  const runIds = factory.projector.state.works[workId].runIds;
  const events = (type: string) => factory.deps.ledger.stream(runStream(runIds.at(-1)!)).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);
  const calls = readFileSync(join(bin, 'calls'), 'utf8').split('\n');
  return { events, runs: runIds.length, body: readFileSync(join(bin, 'body'), 'utf8'), bodies: readFileSync(join(bin, 'bodies'), 'utf8').split('\0').slice(0, -1), merges: calls.filter((l) => l === 'pr merge').length };
}

type Result = Awaited<ReturnType<typeof setup>>;
let correctedRun: Promise<Result> | undefined, plainRun: Promise<Result> | undefined, resumedRun: Promise<Result> | undefined;
const corrected = () => (correctedRun ??= setup({ wrong: true }));
const plain = () => (plainRun ??= setup({ wrong: false }));
const resumed = () => (resumedRun ??= setup({ wrong: true, breakPush: true }));
const decision = (r: Result) => r.events('integration.merge-decision')[0] as { auto: boolean; reasons: string[]; facts: { testCorrections: number } };

test('AC1: slice.completed of a corrected slice records the test engineer answer as testCorrection', T, async () => {
  const r = await corrected();
  assert.deepEqual(r.events('slice.completed').map((p) => p.testCorrection), [NOTES]);
});
test('AC1: slice.completed of a slice without a correction has no testCorrection key', T, async () => {
  const r = await plain();
  assert.deepEqual(r.events('slice.completed').map((p) => 'testCorrection' in p), [false]);
});
test('AC5: the PR body of a corrected run starts with the notice and refers to the issue instead of closing it', T, async () => {
  const r = await corrected();
  assert.ok(r.body.startsWith(`${NOTICE}\n\n`), r.body.slice(0, 600));
  assert.ok(!r.body.slice(NOTICE.length + 2).startsWith('>') && r.body.includes('Produced by the lightsOff dark factory'), r.body);
  assert.ok(r.body.endsWith('\n\nRefs acme/textkit#12'), r.body.slice(-200));
  assert.ok(!r.body.includes('Closes acme/textkit#12'));
});
test('AC5: a corrected run is not merged automatically, for the one test-corrections reason', T, async () => {
  const r = await corrected();
  const d = decision(r);
  assert.deepEqual([d.facts.testCorrections, d.auto, d.reasons], [1, false, [REASON]]);
  assert.deepEqual([r.events('integration.merged').length, r.merges], [0, 0]);
});
test('AC6: a resumed run that reuses the corrected slice keeps the notice and Refs in the PR body', T, async () => {
  const r = await resumed();
  assert.equal(r.runs, 2);
  assert.ok(r.body.startsWith(`${NOTICE}\n\n`), r.body.slice(0, 600));
  assert.ok(r.body.endsWith('\n\nRefs acme/textkit#12') && !r.body.includes('Closes acme/textkit#12'), r.body.slice(-200));
});
test('AC6: a resumed run that reuses the corrected slice counts the correction and merges nothing', T, async () => {
  const r = await resumed();
  const d = decision(r);
  const i = d.reasons.indexOf(RESUMED);
  assert.deepEqual([d.facts.testCorrections, d.auto, d.reasons.slice(i, i + 2)], [1, false, [RESUMED, REASON]]);
  assert.deepEqual([r.events('integration.merged').length, r.merges], [0, 0]);
});
test('AC7: a run without a correction keeps today\'s body and is merged automatically', T, async () => {
  const r = await plain();
  assert.ok(!r.body.includes('[!WARNING]') && r.body.endsWith('\n\nCloses acme/textkit#12'), r.body.slice(-200));
  assert.deepEqual([r.events('integration.merged').length, r.merges], [1, 1]);
  assert.equal(decision(r).facts.testCorrections, 0);
});
test('with two slices, both PRs get the notice and Refs when only the first slice was corrected', T, async () => {
  const r = await setup({ wrong: true, two: true });
  assert.deepEqual(Object.fromEntries(r.events('slice.completed').map((p) => [p.sliceId, p.testCorrection])), { S1: NOTES, S2: undefined });
  assert.deepEqual(r.bodies.map((b) => [b.startsWith(`${NOTICE}\n\n`), b.endsWith('\n\nRefs acme/textkit#12'), b.includes('Closes acme')]), [[true, true, false], [true, true, false]]);
  assert.deepEqual([decision(r).facts.testCorrections, r.merges], [1, 0]);
});
test('a corrected test counts even when the test engineer gives no answer', T, async () => {
  const r = await setup({ wrong: true, notes: [] });
  assert.deepEqual(r.events('slice.completed').map((p) => p.testCorrection), [[]]);
  assert.ok(r.body.startsWith('> [!WARNING]') && r.body.includes('\n> - (none)\n'), r.body.slice(0, 600));
  assert.deepEqual([decision(r).facts.testCorrections, r.merges], [1, 0]);
});
