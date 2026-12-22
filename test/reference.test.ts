import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Reference from '../src/agents/reference.ts';
import { SPEC_WRITER_TASK, draftSpec, runStream } from '../src/agents/pipeline.ts';
import { createWork, specToMarkdown, workStream } from '../src/agents/supervisor.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { Spec } from '../src/contracts/schemas.ts';

// Loaded so a missing module fails each test on its own instead of aborting the file.
const ref: typeof Reference = await import('../src/agents/reference.ts').catch((e: unknown) => ({ missingReference: () => { throw e; }, referenceLines: () => { throw e; } }) as unknown as typeof Reference);
const { missingReference, referenceLines } = ref;
const T = { timeout: 10_000 };
const ROOT = join(import.meta.dirname, '..');
const F = '```';
const spec = (constraints: string[], extra: Partial<Spec> = {}): Spec => ({ title: 't', problem: 'p', goals: [], nonGoals: [], acceptanceCriteria: [], constraints, assumptions: [], openQuestions: [], ...extra }) as unknown as Spec;

// AC1
test('AC1: SPEC_WRITER_TASK says later agents see only the spec, not the request', T, () => {
  assert.match(SPEC_WRITER_TASK, /later agents see only the spec/i);
});
test('AC1: SPEC_WRITER_TASK requires reference code, rule tables and data to be copied word for word into constraints', T, () => {
  assert.match(SPEC_WRITER_TASK, /word for word/i);
  assert.match(SPEC_WRITER_TASK, /`constraints`|constraints/);
  assert.match(SPEC_WRITER_TASK, /reference code/i);
  assert.match(SPEC_WRITER_TASK, /rule tables/i);
  assert.match(SPEC_WRITER_TASK, /summar/i);
  assert.match(SPEC_WRITER_TASK, /pointer/i);
});
test('AC1: SPEC_WRITER_TASK keeps the one-criterion-per-behaviour guidance and both stages use it', T, () => {
  assert.match(SPEC_WRITER_TASK, /one acceptance criterion per behaviour/i);
  assert.match(SPEC_WRITER_TASK, /examples/i);
  assert.match(SPEC_WRITER_TASK, /`then`/);
  const src = readFileSync(join(ROOT, 'src', 'agents', 'pipeline.ts'), 'utf8');
  assert.equal((src.match(/task:[^\n]*\bSPEC_WRITER_TASK\b/g) ?? []).length, 2);
});

// AC2
test('AC2a: a request with no fenced blocks has no reference lines', T, () => {
  assert.deepEqual(referenceLines('just prose\nmore prose'), []);
});
test('AC2b,k: inner lines of a ``` block are returned, not the fences or lines outside', T, () => {
  assert.deepEqual(referenceLines(`before\n${F}\nfoo()\nbar()\n${F}\nafter`), ['foo()', 'bar()']);
});
test('AC2c: ~~~ fences count like ``` fences', T, () => {
  assert.deepEqual(referenceLines('x\n~~~\nfoo\n~~~\ny'), ['foo']);
});
test('AC2d: indented fences count', T, () => {
  assert.deepEqual(referenceLines(`x\n   ${F}\nfoo\n   ${F}\ny`), ['foo']);
});
test('AC2e: an info string after the opening fence is allowed and is not a reference line', T, () => {
  assert.deepEqual(referenceLines(`${F}python\nprint(1)\n${F}`), ['print(1)']);
});
test('AC2f: a ~~~ line inside a ``` block is content', T, () => {
  assert.deepEqual(referenceLines(`${F}\na\n~~~\nb\n${F}\noutside`), ['a', '~~~', 'b']);
});
test('AC2f: a ``` line inside a ```` block is content', T, () => {
  assert.deepEqual(referenceLines('````\na\n```\nb\n````\noutside'), ['a', '```', 'b']);
});
test('AC2g: an unclosed block runs to the end of the request', T, () => {
  assert.deepEqual(referenceLines(`intro\n${F}\nfoo\nbar`), ['foo', 'bar']);
});
test('AC2h: blank and whitespace-only lines inside blocks are excluded', T, () => {
  assert.deepEqual(referenceLines(`${F}\nfoo\n\n   \t\nbar\n${F}`), ['foo', 'bar']);
});
test('AC2i: lines are normalised (white space collapsed, trimmed, trailing comma dropped) and deduplicated in first-appearance order', T, () => {
  assert.deepEqual(referenceLines(`${F}\n  a   =  1,\nb\na = 1\n${F}`), ['a = 1', 'b']);
});
test('AC2j: only one trailing comma is dropped', T, () => {
  assert.deepEqual(referenceLines(`${F}\nx,,\n${F}`), ['x,']);
});

// AC3
test('AC3a: a request without fenced blocks has nothing missing', T, () => {
  assert.deepEqual(missingReference('no code here', spec([])), []);
});
test('AC3b: a line copied into constraints with different spacing or line breaks is present', T, () => {
  assert.deepEqual(missingReference(`${F}\nconst a = { b: 1 };\n${F}`, spec(['const   a =\n  { b: 1 };'])), []);
});
test('AC3c: a reference line with a trailing comma is present when the spec has it without the comma', T, () => {
  assert.deepEqual(missingReference(`${F}\n'foo': 'bar',\n${F}`, spec(["'foo': 'bar'"])), []);
});
test('AC3d: a line with backslashes and quotes copied verbatim is present (no JSON escaping)', T, () => {
  const line = '/(quiz)zes$/i => "\\1"';
  assert.deepEqual(missingReference(`${F}\n${line}\n${F}`, spec([line])), []);
});
test('AC3: string values nested in arrays and objects of the spec count', T, () => {
  const s = spec([], { acceptanceCriteria: [{ id: 'AC1', scenario: 's', given: 'g', when: 'w', then: 'it returns 42' }] } as Partial<Spec>);
  assert.deepEqual(missingReference(`${F}\nit returns 42\n${F}`, s), []);
});
test('AC3e,f: lines in no string value are returned in order, each at most once', T, () => {
  assert.deepEqual(missingReference(`${F}\nzeta()\nkept()\nalpha()\nzeta()\n${F}`, spec(['kept()'])), ['zeta()', 'alpha()']);
});

// AC4
function tinyRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'lightsoff-ref-repo-'));
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { stdio: 'ignore' });
  git('init', '-q'); writeFileSync(join(dir, 'README.md'), '# r\n'); git('add', '.'); git('commit', '-qm', 'init'); return dir;
}
const manifest = (location: string) => ({ driver: { name: 'mock', ssoConfirmed: true }, repos: [{ id: 'r', name: 'r', location, testCommand: 'npm test' }], credentials: [],
  permissions: { push: false, openPr: 'none', branchPrefix: 'factory/' }, constraints: { maxChangedLines: 200, maxFiles: 8 }, notes: [] }) as any;
const SLUG = 'Add a slugify(text) function so consumers stop re-implementing URL slugs.';
const PRESENT = ['No new dependencies', 'ESM export from src/index.js'];
const block = (lines: string[]) => `${SLUG}\n\n${F}\n${lines.join('\n')}\n${F}\n`;
async function drafted(request: string) {
  const config = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-ref-')), '.factory') }) as any;
  const deps = createDeps(config, { mock: new MockDriver(0) });
  const id = createWork(deps, { title: 'slugify', request, repoId: 'r', mode: 'spec' });
  const out = await draftSpec(deps, id, manifest(tinyRepo()));
  const evs = [...deps.ledger.stream(workStream(id))];
  const text = String(evs.filter((e) => e.type === 'work.message' && (e.payload as any).kind === 'spec').at(-1)?.payload.text);
  return { out: out!, text, drafted: evs.some((e) => e.type === 'work.spec.drafted') };
}
const base = (s: Spec) => `The Spec Writer drafted this. **Accept** it to continue, or reply with changes.\n\n${specToMarkdown(s)}`;
const heading = (m: number, t: number) => `**${m} of ${t} reference lines from the request are not in this spec.** Later agents see only the spec. Missing:`;

test('AC4: the review message is unchanged when no reference lines are missing', { timeout: 20_000 }, async () => {
  const { out, text } = await drafted(block(PRESENT));
  assert.equal(text, base(out));
});
test('AC4: 3 missing lines are listed under the heading with no "and N more"', { timeout: 20_000 }, async () => {
  const { out, text, drafted: ok } = await drafted(block([...PRESENT, 'm1()', 'm2()', 'm3()']));
  assert.equal(text, `${base(out)}\n\n${heading(3, 5)}\n- \`m1()\`\n- \`m2()\`\n- \`m3()\``);
  assert.ok(ok, 'the spec is still recorded as drafted');
});
test('AC4: exactly 5 missing lines list five items and no "and N more"', { timeout: 20_000 }, async () => {
  const { out, text } = await drafted(block(['m1()', 'm2()', 'm3()', 'm4()', 'm5()']));
  assert.equal(text, `${base(out)}\n\n${heading(5, 5)}\n- \`m1()\`\n- \`m2()\`\n- \`m3()\`\n- \`m4()\`\n- \`m5()\``);
});
test('AC4: 8 missing lines list five items then "- and 3 more"', { timeout: 20_000 }, async () => {
  const { out, text } = await drafted(block(['m1()', 'm2()', 'm3()', 'm4()', 'm5()', 'm6()', 'm7()', 'm8()']));
  assert.equal(text, `${base(out)}\n\n${heading(8, 8)}\n- \`m1()\`\n- \`m2()\`\n- \`m3()\`\n- \`m4()\`\n- \`m5()\`\n- and 3 more`);
});

// AC5
function setupFactory() {
  const dir = mkdtempSync(join(tmpdir(), 'lightsoff-ref-e2e-'));
  const repo = join(dir, 'textkit');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(dir, '.factory') });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: new MockDriver(0) }));
  factory.boot();
  return { factory, repo };
}
async function verifiedSetup(factory: Factory, repo: string) {
  factory.startSetup();
  await factory.setupAnswer('Use the mock driver please, I am already logged in');
  await factory.setupAnswer(repo);
  await factory.setupAnswer('Stay local only, no push and no pr');
  await factory.setupAnswer('defaults are fine');
}
const REQ = (lines: string[]) => `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nNon-goals: transliteration. Constraint: no new dependencies.\n\n${F}\n${lines.join('\n')}\n${F}\n`;
const runEvents = (factory: Factory, runId: string) => [...factory.deps.ledger.stream(runStream(runId))];

test('AC5: an unreviewed run records spec.reference.missing with {missing, total} and goes on', { timeout: 120_000 }, async () => {
  const { factory, repo } = setupFactory();
  await verifiedSetup(factory, repo);
  const id = await factory.submitWork({ title: 'slugify', request: REQ(['No new dependencies', 'm1()', 'm2()', 'm2()']), mode: 'request' });
  await factory.idle();
  const evs = runEvents(factory, factory.projector.state.works[id].runIds[0]);
  const ev = evs.find((e) => e.type === 'spec.reference.missing');
  assert.deepEqual(ev?.payload, { missing: 2, total: 3 });
  assert.ok(evs.findIndex((e) => e.type === 'run.spec') > evs.indexOf(ev!), 'the run goes on past the spec stage');
  assert.ok(!evs.some((e) => e.type === 'run.failed'));
});
test('AC5: a run whose spec was accepted records no spec.reference.missing', { timeout: 120_000 }, async () => {
  const { factory, repo } = setupFactory();
  await verifiedSetup(factory, repo);
  const id = await factory.submitWork({ title: 'slugify', request: REQ(['m1()']), mode: 'spec' });
  await factory.idle();
  await factory.acceptSpec(id);
  await factory.idle();
  const runId = factory.projector.state.works[id].runIds[0];
  assert.ok(runId, 'accepting the spec starts a run');
  assert.ok(runEvents(factory, runId).some((e) => e.type === 'run.spec'));
  assert.ok(!runEvents(factory, runId).some((e) => e.type === 'spec.reference.missing'));
});
