import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import * as pipelineMod from '../src/agents/pipeline.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assess, complexityScore, createWork, estimateTouchedFiles, proposePlan, referencedPaths, scopeRubric, workStream } from '../src/agents/supervisor.ts';
import * as configMod from '../src/core/config.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { MockDriver } from '../src/drivers/mock.ts';

const repo = { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test' };

test('vague request without ACs is not ready and gets targeted questions', () => {
  const s = scopeRubric('make login faster and more robust etc', repo);
  assert.equal(s.ready, false);
  assert.ok(s.missing.includes('testable acceptance criteria'));
  assert.ok(s.vagueTerms.includes('faster') && s.vagueTerms.includes('robust'));
  assert.ok(s.questions.length > 0 && s.questions.length <= 5);
});

test('well-formed request is ready', () => {
  const s = scopeRubric(
    `Add slugify(text) so consumers stop re-implementing URL slugs inconsistently across services.

- Given "Hello World" when slugify is called then it returns "hello-world"
- Given a non-string when slugify is called then it throws TypeError

Non-goals: transliteration. Constraint: no new dependencies.`,
    repo,
  );
  assert.equal(s.ready, true, JSON.stringify(s));
  assert.ok(s.score >= 70);
});

test('no repo means not ready', () => {
  assert.equal(scopeRubric('Given x when y then z. Long enough problem statement here for scoring.', undefined).ready, false);
});

test('complexity: risk domains raise the track; trivial stays XS', () => {
  assert.equal(complexityScore('Add slugify helper. Given x then y.', undefined, { files: [] }).track, 'XS');
  const c = complexityScore('Change login session tokens to JWT with encryption, add a database migration and a new public API endpoint with RBAC permissions', undefined, { files: [] });
  assert.ok(['L', 'XL'].includes(c.track), c.track);
  assert.ok(c.factors.some((f) => f.name.startsWith('authentication')));
});

const FILES = ['src/index.js', 'src/capitalize.js', 'src/auth/session.ts', 'src/auth/token.ts', 'src/api/routes.ts', 'lib/db/pool.ts', 'test/capitalize.test.js', 'README.md'];

test('complexity: referenced paths resolve against the repo, and new paths count as added files', () => {
  assert.deepEqual(referencedPaths('Touch src/auth/session.ts and capitalize.js, e.g. not prose. Node.js is fine.').sort(), ['capitalize.js', 'src/auth/session.ts']);
  const t = estimateTouchedFiles('Update src/auth/session.ts and capitalize.js; add src/slugify.js', FILES);
  assert.deepEqual(t.existing.sort(), ['src/auth/session.ts', 'src/capitalize.js']);
  assert.deepEqual(t.added, ['src/slugify.js']);
});

test('complexity: the repo file count is used (large codebase), not ignored', () => {
  const big = Array.from({ length: 2500 }, (_, i) => `src/m${i}.ts`);
  const c = complexityScore('Add slugify helper. Given x then y.', undefined, { files: big });
  assert.ok(c.factors.some((f) => f.name === 'large codebase' && f.evidence.includes('2500')), JSON.stringify(c.factors));
  assert.equal(complexityScore('Add slugify helper. Given x then y.', undefined, { files: FILES }).factors.length, 0);
});

test('complexity: a change spanning more files than the budget raises the track', () => {
  const text = 'Rename the helper in src/index.js, src/capitalize.js, src/api/routes.ts, lib/db/pool.ts and add src/a/one.ts, src/b/two.ts';
  const small = complexityScore(text, undefined, { files: FILES, maxFiles: 8 });
  const tight = complexityScore(text, undefined, { files: FILES, maxFiles: 4 });
  assert.ok(small.factors.some((f) => f.name === 'cross-module'));
  assert.ok(tight.factors.some((f) => f.name === 'exceeds file budget'), JSON.stringify(tight.factors));
  assert.ok(tight.score > small.score);
});

const factorNames = (text: string) => complexityScore(text, undefined, { files: [] }).factors.map((f) => f.name);

test('complexity: a risk keyword only inside inline backticks is ignored', () => {
  assert.ok(!factorNames('Show a hint telling the user to run `npm install` when the probe fails').includes('new dependency'));
});

test('complexity: risk keywords only inside a fenced code block are ignored', () => {
  const names = factorNames('Improve the hint for this probe output:\n```\nlogin failed: permission denied\n```\nthanks');
  assert.ok(!names.includes('authentication / session'), JSON.stringify(names));
  assert.ok(!names.includes('permissions / access control'), JSON.stringify(names));
});

test('complexity: a risk keyword only inside double quotes is ignored', () => {
  assert.ok(!factorNames('Improve the hint shown when the probe prints "session expired"').includes('authentication / session'));
});

test('complexity: installing a tool is not a new dependency', () => {
  assert.ok(!factorNames('Add a remediation hint telling the user to install Claude Code or run the installer').includes('new dependency'));
});

test('complexity: adding a dependency still counts as a new dependency', () => {
  assert.ok(factorNames('add a new dependency for parsing').includes('new dependency'));
  assert.ok(factorNames('add the zod package').includes('new dependency'));
  assert.ok(factorNames('install the lodash library').includes('new dependency'));
  assert.ok(factorNames('npm install lodash').includes('new dependency'));
  assert.ok(factorNames('pnpm add zod').includes('new dependency'));
});

test('complexity: an unquoted "permission denied" error is not access control', () => {
  assert.ok(!factorNames('Show a remediation hint when the probe fails with permission denied').includes('permissions / access control'));
});

test('complexity: genuine access-control work still counts', () => {
  assert.ok(factorNames('add an admin role').includes('permissions / access control'));
  assert.ok(factorNames('check permissions before deleting').includes('permissions / access control'));
});

test('complexity: an unquoted authentication keyword still counts', () => {
  assert.ok(factorNames('add SSO login').includes('authentication / session'));
});

test('complexity: a keyword both quoted and unquoted counts exactly once', () => {
  const names = factorNames('Add SSO login and update the hint that shows "login failed"');
  assert.equal(names.filter((n) => n === 'authentication / session').length, 1);
});

test('complexity: evidence quotes the matched unquoted text', () => {
  const f = complexityScore('add SSO login', undefined, { files: [] }).factors.find((x) => x.name === 'authentication / session');
  assert.match(f?.evidence ?? '', /^mentions "(SSO|login)"$/i);
});

test('complexity: an unbalanced quote or backtick does not hide the rest of the request', () => {
  assert.ok(factorNames('add SSO login, see the "setup notes').includes('authentication / session'));
  assert.ok(factorNames('add SSO login, see the `setup notes').includes('authentication / session'));
});

// ── S1: critical paths, recovery / restart, route ────────────────────────────────
const cp = (text: string, facts: Record<string, unknown>) => complexityScore(text, undefined, facts as any);
const cpFactor = (c: { factors: Array<{ name: string }> }) => c.factors.filter((f) => f.name === 'critical paths') as any[];
const criticalPathsFor = (cfg: unknown, id: string): string[] => (configMod as any).criticalPathsFor(cfg, id);

test('critical paths: default config has none, and criticalPathsFor returns [] for any repo', () => {
  assert.deepEqual((DEFAULT_CONFIG as any).criticalPaths, {});
  assert.deepEqual(criticalPathsFor(DEFAULT_CONFIG, 'any-repo'), []);
});

test('critical paths: criticalPathsFor returns the configured list for a repo', () => {
  const cfg = { ...DEFAULT_CONFIG, criticalPaths: { lightsOff: ['src/agents/orchestrator.ts', 'src/server/**'] } };
  assert.deepEqual(criticalPathsFor(cfg, 'lightsOff'), ['src/agents/orchestrator.ts', 'src/server/**']);
});

test('critical paths: criticalPathsFor returns [] for an unknown repo', () => {
  assert.deepEqual(criticalPathsFor({ ...DEFAULT_CONFIG, criticalPaths: { lightsOff: ['src/server/**'] } }, 'other-repo'), []);
});

test('critical paths: an existing touched file that matches adds one weight-3 factor', () => {
  const text = 'Tidy up src/agents/orchestrator.ts';
  const base = cp(text, { files: ['src/agents/orchestrator.ts'] });
  const c = cp(text, { files: ['src/agents/orchestrator.ts'], criticalPaths: ['src/agents/orchestrator.ts'] });
  assert.equal(cpFactor(c).length, 1, JSON.stringify(c.factors));
  assert.equal(cpFactor(c)[0].weight, 3);
  assert.match(cpFactor(c)[0].evidence, /src\/agents\/orchestrator\.ts/);
  assert.equal(c.score, Math.min(10, base.score + 3));
});

test('critical paths: a new (added) touched file that matches adds the factor', () => {
  const c = cp('Add src/server/resume.ts', { files: [], criticalPaths: ['src/server/**'] });
  assert.equal(cpFactor(c)[0]?.weight, 3, JSON.stringify(c.factors));
  assert.match(cpFactor(c)[0].evidence, /src\/server\/resume\.ts/);
});

test('critical paths: evidence lists at most 3 matching files', () => {
  const c = cp('Add src/a1.ts, src/a2.ts, src/a3.ts, src/a4.ts and src/a5.ts', { files: [], criticalPaths: ['src/**'] });
  assert.equal(cpFactor(c).length, 1, JSON.stringify(c.factors));
  assert.equal(cpFactor(c)[0].weight, 3);
  assert.ok((cpFactor(c)[0].evidence.match(/src\/a\d\.ts/g) ?? []).length <= 3, cpFactor(c)[0].evidence);
});

test('critical paths: configured but unmatched leaves the result unchanged', () => {
  const c = cp('Fix a typo in README.md', { files: ['README.md'], criticalPaths: ['src/core/ledger.ts'] });
  assert.deepEqual(c, cp('Fix a typo in README.md', { files: ['README.md'] }));
});

test('critical paths: an empty or omitted list leaves the result unchanged', () => {
  const text = 'Tidy up src/agents/orchestrator.ts';
  const expected = { score: 0, track: 'XS', factors: [], rationale: 'Small, low-risk change with no risk domains detected.' };
  assert.deepEqual(cp(text, { files: [], criticalPaths: [] }), expected);
  assert.deepEqual(cp(text, { files: [] }), expected);
});

const MANIFEST = {
  driver: { name: 'mock', ssoConfirmed: true }, repos: [{ id: 'r', name: 'r', location: '/nonexistent/r', testCommand: 'npm test' }], credentials: [],
  permissions: { push: false, openPr: 'none', branchPrefix: 'factory/' }, constraints: { maxChangedLines: 200, maxFiles: 8 }, notes: [],
} as any;
const planDeps = { config: DEFAULT_CONFIG, drivers: { forRole: () => ({ name: 'mock' }) } } as any;
const assessment = (track: string, names: string[]) => ({ score: 3, track, rationale: 'x', factors: names.map((name) => ({ name, weight: 3, evidence: 'e' })) }) as any;

test('proposePlan: a track S assessment with the critical paths factor needs approval', () => {
  assert.equal(proposePlan(planDeps, assessment('S', ['critical paths']), MANIFEST).needsApproval, true);
});

test('proposePlan: a track S assessment without the critical paths factor does not need approval', () => {
  assert.equal(proposePlan(planDeps, assessment('S', ['cross-module']), MANIFEST).needsApproval, false);
});

test('proposePlan: grants still force approval', () => {
  assert.equal(proposePlan(planDeps, assessment('XS', []), MANIFEST, ['docs/**']).needsApproval, true);
});

const CRITICAL_REQUEST = `Add a slugify(text) helper to src/agents/orchestrator.ts so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"
- Given a non-string when slugify is called then it throws a TypeError

Non-goals: transliteration.`;

async function assessCritical() {
  const config = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-sv-')), '.factory'), criticalPaths: { r: ['src/agents/**'] } }) as any;
  const deps = createDeps(config, { mock: new MockDriver(0) });
  const id = createWork(deps, { title: 't', request: CRITICAL_REQUEST, repoId: 'r', mode: 'request' });
  const w = await assess(deps, id, MANIFEST);
  const plan = [...deps.ledger.stream(workStream(id))].map((e) => e.payload as any).filter((p) => p.kind === 'plan').at(-1);
  return { deps, w, plan };
}

test('assess: passes the repo critical paths into sizing', async () => {
  const { deps, w } = await assessCritical();
  const expected = cp(CRITICAL_REQUEST, { files: [], maxFiles: 8, criticalPaths: criticalPathsFor(deps.config, 'r') });
  assert.deepEqual(w.complexity, expected);
  assert.equal(cpFactor(w.complexity!).length, 1, JSON.stringify(w.complexity));
});

test('assess: the plan message names the critical paths reason for approval', async () => {
  const { w, plan } = await assessCritical();
  assert.equal(w.plan?.needsApproval, true);
  assert.match(plan?.text ?? '', /approval is required/);
  assert.match(plan?.text ?? '', /this work touches critical paths/);
});

const RECOVERY = (text: string) => complexityScore(text, undefined, { files: [] }).factors.find((f) => f.name === 'recovery / restart');

test('recovery / restart: each unquoted keyword adds a weight-1 factor quoting the word', () => {
  assert.deepEqual(RECOVERY('make the worker restart cleanly'), { name: 'recovery / restart', weight: 1, evidence: 'mentions "restart"' });
  assert.deepEqual(RECOVERY('let runs resume after a stop'), { name: 'recovery / restart', weight: 1, evidence: 'mentions "resume"' });
  assert.deepEqual(RECOVERY('recover stuck stages'), { name: 'recovery / restart', weight: 1, evidence: 'mentions "recover"' });
  assert.deepEqual(RECOVERY('survive a crash mid-stage'), { name: 'recovery / restart', weight: 1, evidence: 'mentions "crash"' });
  assert.deepEqual(RECOVERY('abandon orphaned runs'), { name: 'recovery / restart', weight: 1, evidence: 'mentions "abandon"' });
});

test('recovery / restart: keywords only inside quotes are ignored', () => {
  assert.equal(RECOVERY('Show the hint for `resume` and `crash`\n```\nrestart recover abandon\n```\nand "abandon run" text'), undefined);
});

test('recovery / restart: keywords embedded in other words do not count', () => {
  assert.equal(RECOVERY('the parser presumes valid input'), undefined);
});

test('public API: unquoted route or routes counts as public API', () => {
  assert.ok(factorNames('add a route for health').includes('public API / breaking change'));
  assert.ok(factorNames('rename the routes for users').includes('public API / breaking change'));
});

test('public API: a route only inside backticks is ignored', () => {
  assert.ok(!factorNames('fix the typo in the `route` hint').includes('public API / breaking change'));
});

test('complexity: the setup-probe remediation request is not over-sized by dependency or permission factors', () => {
  const names = factorNames('Add remediation hints for failed setup probes: if Claude Code is missing, tell the user to install Claude Code; if the probe fails with permission denied, suggest checking the folder owner.');
  assert.ok(!names.includes('new dependency'), JSON.stringify(names));
  assert.ok(!names.includes('permissions / access control'), JSON.stringify(names));
});

const pipelineSource = readFileSync(join(import.meta.dirname, '..', 'src', 'agents', 'pipeline.ts'), 'utf8');

test('spec writer task: the shared constant tells the Spec Writer to write one acceptance criterion per behaviour', { timeout: 10_000 }, () => {
  assert.match(pipelineMod.SPEC_WRITER_TASK, /one acceptance criterion per behaviour/i);
});

test('spec writer task: the shared constant puts several examples of one behaviour in that criterion\'s then', { timeout: 10_000 }, () => {
  assert.match(pipelineMod.SPEC_WRITER_TASK, /examples/i);
  assert.match(pipelineMod.SPEC_WRITER_TASK, /`then`/);
});

test('spec writer task: spec drafting and the run\'s spec stage both use the shared constant', { timeout: 10_000 }, () => {
  const uses = pipelineSource.match(/task:[^\n]*\bSPEC_WRITER_TASK\b/g) ?? [];
  assert.equal(uses.length, 2, 'expected both spec-writer tasks to be built from SPEC_WRITER_TASK');
  assert.ok(!pipelineSource.includes("task: 'Write a testable specification"), 'no spec-writer task should use an inline literal');
});
