import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import * as pipelineMod from '../src/agents/pipeline.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assess, complexityScore, createWork, estimateTouchedFiles, loadWork, proposePlan, referencedPaths, scopeRubric, specToMarkdown, stripNegatedClauses, workStream } from '../src/agents/supervisor.ts';
import * as configMod from '../src/core/config.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import type { Spec } from '../src/contracts/schemas.ts';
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

const kindDeps = () => createDeps(structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-kind-')), '.factory') }) as any, { mock: new MockDriver(0) });
const createdPayload = (deps: ReturnType<typeof createDeps>, id: string) => [...deps.ledger.stream(workStream(id))].find((e) => e.type === 'work.created')?.payload as Record<string, unknown>;

test('createWork: kind tests-only is recorded on the work item and in work.created', { timeout: 10_000 }, () => {
  const deps = kindDeps();
  const id = createWork(deps, { title: 't', request: CRITICAL_REQUEST, repoId: 'r', mode: 'request', kind: 'tests-only' });
  assert.equal(loadWork(deps, id)?.kind, 'tests-only');
  assert.equal(createdPayload(deps, id).kind, 'tests-only');
});

test('createWork: without a kind there is no kind key on the work item or in work.created', { timeout: 10_000 }, () => {
  const deps = kindDeps();
  const id = createWork(deps, { title: 't', request: CRITICAL_REQUEST, repoId: 'r', mode: 'request' });
  assert.equal('kind' in loadWork(deps, id)!, false);
  assert.equal('kind' in createdPayload(deps, id), false);
});

test('proposePlan: a track S assessment with kind tests-only needs approval', { timeout: 10_000 }, () => {
  assert.equal(proposePlan(planDeps, assessment('S', []), MANIFEST, [], [], 'tests-only').needsApproval, true);
});

test('proposePlan: a track S assessment without a kind does not need approval', { timeout: 10_000 }, () => {
  assert.equal(proposePlan(planDeps, assessment('S', []), MANIFEST).needsApproval, false);
});

test('assess: a small tests-only work item awaits approval because it must not change behaviour', { timeout: 10_000 }, async () => {
  const deps = kindDeps();
  const id = createWork(deps, { title: 't', request: CRITICAL_REQUEST, repoId: 'r', mode: 'request', kind: 'tests-only' });
  const w = await assess(deps, id, MANIFEST);
  const plan = [...deps.ledger.stream(workStream(id))].map((e) => e.payload as any).filter((p) => p.kind === 'plan').at(-1);
  assert.equal(w.status, 'awaiting-approval');
  assert.ok((plan?.text ?? '').includes('**Your approval is required** before I dispatch (this work must not change behaviour).'), plan?.text);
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

// ── Negated clauses and fenced code length ───────────────────────────────────────
const T = { timeout: 10_000 };
const BUILD_FILES = ['Cargo.toml', 'pyproject.toml', 'package.json', 'pnpm-lock.yaml', 'Cargo.lock', 'src/lib.rs', 'crates/a/Cargo.toml', 'py/pyproject.toml', 'web/package.json'];
const negated = (text: string) => complexityScore(text, undefined, { files: BUILD_FILES, maxFiles: 1 }).factors.map((f) => f.name);

test('negation: "No new dependencies." adds no factor', T, () => {
  assert.deepEqual(negated('No new dependencies.'), []);
});

test('negation: "Don\'t change Cargo.toml, pyproject.toml or the lockfiles." adds no factor', T, () => {
  assert.deepEqual(negated("Don't change Cargo.toml, pyproject.toml or the lockfiles."), []);
});

test('negation: "Leave the build and lock files as they are." adds no factor', T, () => {
  assert.deepEqual(negated('Leave the build and lock files as they are.'), []);
});

test('negation: "Do not modify package.json or pnpm-lock.yaml." adds no factor', T, () => {
  assert.deepEqual(negated('Do not modify package.json or pnpm-lock.yaml.'), []);
});

test('negation: paths named in a negated clause are not in the touched-file estimate', T, () => {
  const t = estimateTouchedFiles('Do not modify package.json or pnpm-lock.yaml.', BUILD_FILES);
  assert.deepEqual([...t.existing, ...t.added], []);
});

test('negation: a negated clause naming files in many directories adds no cross-module factor', T, () => {
  assert.deepEqual(negated('Never touch crates/a/Cargo.toml, py/pyproject.toml or web/package.json.'), []);
});

test('negation: a negated list item after a list marker adds no factor', T, () => {
  assert.deepEqual(negated('- Avoid new dependencies\n* NEVER edit Cargo.toml or package.json\n1. without a new dependency'), []);
});

test('negation: a negated clause after an ordinary clause is ignored, the ordinary clause still counts', T, () => {
  assert.deepEqual(factorNames('Add SSO login. No new dependencies.'), ['authentication / session']);
});

test('negation: a clause with a negation word later on still adds new dependency', T, () => {
  assert.ok(factorNames('Add a new dependency on zod; no other changes.').includes('new dependency'));
});

test('negation: a clause with "never" later on still adds concurrency', T, () => {
  assert.ok(factorNames('Fix the race where the lock is never released.').includes('concurrency'));
});

test('negation: ordinary clauses still count every named file and add the files factor', T, () => {
  const files = ['src/auth/session.ts', 'src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'];
  const text = 'Update src/auth/session.ts and src/a.ts and src/b.ts and src/c.ts and src/d.ts.';
  assert.equal(estimateTouchedFiles(text, files).existing.length, 5);
  assert.ok(complexityScore(text, undefined, { files, maxFiles: 8 }).factors.some((f) => f.name === 'touches many files'));
});

test('long request: a closed fenced code block does not count towards the length', T, () => {
  const text = `Port the helper below to Rust.\n\n\`\`\`\n${'x = 1\n'.repeat(800)}\`\`\`\n`;
  assert.ok(text.length > 4000);
  assert.ok(!factorNames(text).includes('long request'), JSON.stringify(factorNames(text)));
});

test('long request: prose over 4000 characters still adds long request with weight 1', T, () => {
  const text = 'Add a slugify helper that trims the input. '.repeat(100);
  const f = complexityScore(text, undefined, { files: [] }).factors.find((x) => x.name === 'long request');
  assert.equal(f?.weight, 1);
});

const PORT_FILES = ['src/lib.rs', 'Cargo.toml', 'pyproject.toml', 'tests/test_module.py'];
const PORT_REQUEST = `Port three functions from the Python reference to Rust in src/lib.rs.

clamp(x, lo, hi):
| x | lo | hi | result |
| 5 | 0 | 3 | 3 |
| -1 | 0 | 3 | 0 |

lerp(a, b, t):
| a | b | t | result |
| 0 | 10 | 0.5 | 5 |
| 2 | 4 | 0 | 2 |

sign(x):
| x | result |
| -3 | -1 |
| 0 | 0 |

Reference:
\`\`\`python
${'def clamp(x, lo, hi):\n    return max(lo, min(x, hi))\n'.repeat(48)}\`\`\`

Use only the crates the build already has; leave the build and lock files as they are. Don't change Cargo.toml or pyproject.toml.`;
const PORT_SPEC: Spec = {
  title: 'Port helpers', problem: 'port', goals: [], nonGoals: [], constraints: [], assumptions: [], openQuestions: [],
  acceptanceCriteria: [
    { id: 'AC1', scenario: 'clamp', given: 'x above hi', when: 'clamp runs', then: 'it returns hi' },
    { id: 'AC2', scenario: 'lerp', given: 'a, b and t', when: 'lerp runs', then: 'it interpolates' },
    { id: 'AC3', scenario: 'sign', given: 'a number', when: 'sign runs', then: 'it returns its sign' },
  ],
};
const OVERSIZE = ['new dependency', 'concurrency', 'touches many files', 'cross-module', 'long request'];

test('port-style request without a spec sizes XS or S with no oversizing factor', T, () => {
  const c = complexityScore(PORT_REQUEST, undefined, { files: PORT_FILES });
  assert.ok(['XS', 'S'].includes(c.track), c.track);
  assert.deepEqual(c.factors.filter((f) => OVERSIZE.includes(f.name)), []);
});

test('port-style request with a one-criterion-per-behaviour spec sizes XS or S with no oversizing factor', T, () => {
  const c = complexityScore(PORT_REQUEST, PORT_SPEC, { files: PORT_FILES });
  assert.ok(['XS', 'S'].includes(c.track), c.track);
  assert.deepEqual(c.factors.filter((f) => OVERSIZE.includes(f.name)), []);
});

// ── Stays-as-is clauses and label-prefixed negations ────────────────────────────
const STAY_FILES = [...BUILD_FILES, 'uv.lock', 'src/queue.ts', 'tests/test_module.py', 'tests/test_ordinal.py'];
const touchedBy = (text: string) => { const t = estimateTouchedFiles(text, STAY_FILES); return [...t.existing, ...t.added]; };
const namesOn = (text: string) => complexityScore(text, undefined, { files: STAY_FILES }).factors.map((f) => f.name);

test('stays as is: "Keep Cargo.lock and package.json unchanged." adds no factor', T, () => {
  assert.deepEqual(namesOn('Keep Cargo.lock and package.json unchanged.'), []);
});

test('stays as is: "Keep Cargo.lock and package.json unchanged." touches no files', T, () => {
  assert.deepEqual(touchedBy('Keep Cargo.lock and package.json unchanged.'), []);
});

test('stays as is: "... then they have no changes." adds no factor', T, () => {
  assert.deepEqual(namesOn('Given the build files, when compared with main, then they have no changes.'), []);
});

test('stays as is: "Existing tests in tests/test_module.py still pass." touches no files and adds no factor', T, () => {
  assert.deepEqual(touchedBy('Existing tests in tests/test_module.py still pass.'), []);
  assert.deepEqual(namesOn('Existing tests in tests/test_module.py still pass.'), []);
});

test('stays as is: the phrases match case-insensitively', T, () => {
  assert.deepEqual(touchedBy('Cargo.lock stays UNTOUCHED; uv.lock is Not Modified\npackage.json and Cargo.toml stay As They Are'), []);
});

test('stays as is: "keep working" drops the clause', T, () => {
  assert.deepEqual(touchedBy('The helpers in tests/test_ordinal.py keep working.'), []);
});

test('stays as is: only the stays-as-is clause is dropped next to a work clause', T, () => {
  const text = 'Change the lock timeout in src/queue.ts. Keep Cargo.lock and package.json unchanged.';
  assert.ok(namesOn(text).includes('concurrency'));
  assert.deepEqual(touchedBy(text), ['src/queue.ts']);
});

test('stays as is: a closed fenced block containing a stays-as-is phrase is kept as is', T, () => {
  assert.deepEqual(touchedBy('```\nsrc/queue.ts unchanged\n```'), ['src/queue.ts']);
});

const STAY_ACS: Spec['acceptanceCriteria'] = [
  { id: 'AC1', scenario: 'Build and lock files are untouched', given: 'the change is complete', when: 'Cargo.toml, Cargo.lock, pyproject.toml and uv.lock are compared with the base branch main', then: 'they have no changes' },
  { id: 'AC2', scenario: 'Earlier ported functions keep working', given: 'the port is done', when: 'the existing tests (tests/test_module.py, tests/test_ordinal.py) are run', then: 'they all pass unchanged' },
];
const STAY_SPEC: Spec = { title: 'Port helpers', problem: 'port', goals: [], nonGoals: [], constraints: [], assumptions: [], openQuestions: [], acceptanceCriteria: STAY_ACS };

test('acceptance criteria with a stays-as-is phrase are dropped whole: no concurrency factor', T, () => {
  const c = complexityScore(specToMarkdown(STAY_SPEC), STAY_SPEC, { files: STAY_FILES });
  assert.ok(!c.factors.some((f) => f.name === 'concurrency'), JSON.stringify(c.factors));
});

test('acceptance criteria with a stays-as-is phrase are dropped whole: none of their files are touched', T, () => {
  assert.deepEqual(touchedBy(specToMarkdown(STAY_SPEC)), []);
});

test('acceptance criteria count still includes dropped criteria', T, () => {
  const spec: Spec = { ...STAY_SPEC, acceptanceCriteria: [...STAY_ACS, ...PORT_SPEC.acceptanceCriteria] };
  const c = complexityScore(specToMarkdown(spec), spec, { files: STAY_FILES });
  assert.deepEqual(c.factors.find((f) => f.name === 'several acceptance criteria')?.evidence, '5 ACs');
});

test('label negation: "Constraint: no new dependencies." adds no new dependency factor', T, () => {
  assert.ok(!namesOn('Constraint: no new dependencies.').includes('new dependency'));
});

test('label negation: stripNegatedClauses blanks "Constraint: no new dependencies."', T, () => {
  assert.doesNotMatch(stripNegatedClauses('Constraint: no new dependencies.'), /dependenc/);
});

test('label negation: "Constraints: don\'t change Cargo.toml." does not touch Cargo.toml', T, () => {
  assert.deepEqual(touchedBy("Constraints: don't change Cargo.toml."), []);
});

test('label negation: a list item "- Constraint: no new dependencies." is negated', T, () => {
  assert.ok(!namesOn('- Constraint: no new dependencies.').includes('new dependency'));
});

test('label negation: a two-word label counts as a label', T, () => {
  assert.ok(!namesOn('Hard constraint: no new dependencies.').includes('new dependency'));
});

test('label negation: a label of three or more words is scored as today', T, () => {
  assert.ok(namesOn('Please note the following: no new dependencies.').includes('new dependency'));
});

test('work clauses: "Change the lock timeout in src/queue.ts." still adds concurrency and touches src/queue.ts', T, () => {
  assert.ok(namesOn('Change the lock timeout in src/queue.ts.').includes('concurrency'));
  assert.deepEqual(touchedBy('Change the lock timeout in src/queue.ts.'), ['src/queue.ts']);
});

test('work clauses: "Add a new dependency on zod." still adds new dependency', T, () => {
  assert.ok(namesOn('Add a new dependency on zod.').includes('new dependency'));
});

test('work clauses: "Goal: add a new dependency on zod." still adds new dependency', T, () => {
  assert.ok(namesOn('Goal: add a new dependency on zod.').includes('new dependency'));
});

test('accepted port spec with stays-as-is criteria sizes XS or S without concurrency, many files or cross-module', T, () => {
  const spec: Spec = {
    title: 'Port three small functions to Rust', problem: 'Port clamp, lerp and sign from the Python reference to src/lib.rs.',
    goals: ['Port clamp, lerp and sign to src/lib.rs'], nonGoals: [], assumptions: [], openQuestions: [],
    constraints: ['Do not modify build or lock files.'],
    acceptanceCriteria: [...PORT_SPEC.acceptanceCriteria, ...STAY_ACS],
  };
  const c = complexityScore(specToMarkdown(spec), spec, { files: ['src/lib.rs', 'Cargo.toml', 'pyproject.toml', 'tests/test_module.py', 'tests/test_ordinal.py'] });
  assert.ok(['XS', 'S'].includes(c.track), c.track);
  assert.deepEqual(c.factors.filter((f) => ['concurrency', 'touches many files', 'cross-module'].includes(f.name)), []);
});

// ── Non-goals, parameter-sense "signature" and lockfile mentions ───────────────────
const NG_FILES = ['src/lib.rs', 'Cargo.toml', 'Cargo.lock', 'src/other/module.ts'];
const ngSpec = (over: Partial<Spec>): Spec => ({
  title: 'Port titleize', problem: 'Port titleize from the Python reference to src/lib.rs.', goals: ['Port titleize to src/lib.rs'],
  nonGoals: [], constraints: [], assumptions: [], openQuestions: [],
  acceptanceCriteria: [{ id: 'AC1', scenario: 'titleize works', given: 'a phrase', when: 'titleize runs', then: 'each word is capitalised' }],
  ...over,
});
const scoreSpec = (spec: Spec, facts: Record<string, unknown> = { files: NG_FILES }) => complexityScore(specToMarkdown(spec), spec, facts as any);
const RISKY_NON_GOALS = ['Changing the build or lock files', 'Adding crates, or changing Cargo.toml, Cargo.lock', 'Rewriting the auth session handling'];

test('non-goals: risk words only in Non-goals add no concurrency or authentication factor', T, () => {
  const names = scoreSpec(ngSpec({ nonGoals: RISKY_NON_GOALS })).factors.map((f) => f.name);
  assert.ok(!names.includes('concurrency'), JSON.stringify(names));
  assert.ok(!names.includes('authentication / session'), JSON.stringify(names));
});

test('non-goals: the same risk words in Goals still add their factors', T, () => {
  const names = scoreSpec(ngSpec({ goals: ['Rewriting the auth session handling', 'Release the lock in the worker'] })).factors.map((f) => f.name);
  assert.ok(names.includes('concurrency') && names.includes('authentication / session'), JSON.stringify(names));
});

test('non-goals: the same risk word in a Constraint still adds its factor', T, () => {
  const names = scoreSpec(ngSpec({ constraints: ['Rewrite the auth session handling'] })).factors.map((f) => f.name);
  assert.ok(names.includes('authentication / session'), JSON.stringify(names));
});

test('non-goals: files named only in Non-goals are not in the touched-file evidence', T, () => {
  const spec = ngSpec({ nonGoals: ['Changing Cargo.toml, Cargo.lock or src/other/module.ts'] });
  const f = scoreSpec(spec, { files: NG_FILES, maxFiles: 0 }).factors.find((x) => x.name === 'exceeds file budget');
  assert.equal(f?.evidence, '~1 file(s): src/lib.rs; budget 0');
});

test('non-goals: files named only in Non-goals add no critical paths or cross-module factor', T, () => {
  const spec = ngSpec({ nonGoals: ['Changing Cargo.toml, Cargo.lock or src/other/module.ts'] });
  const names = scoreSpec(spec, { files: NG_FILES, criticalPaths: ['Cargo.toml', 'Cargo.lock', 'src/other/module.ts'] }).factors.map((f) => f.name);
  assert.deepEqual(names, []);
});

test('non-goals: a file named in both Non-goals and Goals counts once', T, () => {
  const spec = ngSpec({ nonGoals: ['Refactoring src/lib.rs beyond titleize'] });
  const f = scoreSpec(spec, { files: NG_FILES, maxFiles: 0 }).factors.find((x) => x.name === 'exceeds file budget');
  assert.equal(f?.evidence, '~1 file(s): src/lib.rs; budget 0');
});

test('non-goals: scopeRubric still gives the non-goals points for a spec with Non-goals', T, () => {
  assert.ok(!scopeRubric('', undefined, ngSpec({ nonGoals: RISKY_NON_GOALS })).missing.includes('non-goals'));
});

const crypto = (text: string) => complexityScore(text, undefined, { files: [] }).factors.find((f) => f.name === 'cryptography');

test('signature: "registered on the module with upstream\'s signature" adds no cryptography factor', T, () => {
  assert.equal(crypto("titleize is registered on the module with upstream's signature"), undefined);
});

test('signature: "Signature, default and keyword argument match upstream" adds no cryptography factor', T, () => {
  assert.equal(crypto('Signature, default and keyword argument match upstream'), undefined);
});

test('signature: "The function signature keeps the same parameters" adds no cryptography factor', T, () => {
  assert.equal(crypto('The function signature keeps the same parameters'), undefined);
});

test('signature: "Verify the signature of each webhook" adds cryptography with weight 2', T, () => {
  assert.equal(crypto('Verify the signature of each webhook')?.weight, 2);
});

test('signature: "Reject uploads with a bad signature" adds cryptography with weight 2', T, () => {
  assert.equal(crypto('Reject uploads with a bad signature')?.weight, 2);
});

test('signature: a parameter word next to "request" still adds cryptography', T, () => {
  assert.equal(crypto('Add a method that checks the request signature')?.weight, 2);
});

test('signature: a parameter word next to "payload" and "key" still adds cryptography', T, () => {
  assert.equal(crypto('Check the payload signature against the module key')?.weight, 2);
});

test('signature: a parameter-sense clause next to a crypto-sense clause still adds cryptography', T, () => {
  assert.equal(crypto("Match upstream's function signature. Verify the signature of each webhook.")?.weight, 2);
});

const concurrency = (text: string) => complexityScore(text, undefined, { files: [] }).factors.find((f) => f.name === 'concurrency');

test('lockfiles: "Update Cargo.lock" adds no concurrency factor', T, () => {
  assert.equal(concurrency('Update Cargo.lock'), undefined);
});

test('lockfiles: "Regenerate uv.lock and poetry.lock" adds no concurrency factor', T, () => {
  assert.equal(concurrency('Regenerate uv.lock and poetry.lock'), undefined);
});

test('lockfiles: "yarn.lock is refreshed" adds no concurrency factor', T, () => {
  assert.equal(concurrency('yarn.lock is refreshed'), undefined);
});

test('lockfiles: "Commit the lock files" adds no concurrency factor', T, () => {
  assert.equal(concurrency('Commit the lock files'), undefined);
});

test('lockfiles: "Check the LOCK FILE" adds no concurrency factor (any case)', T, () => {
  assert.equal(concurrency('Check the LOCK FILE'), undefined);
});

test('lockfiles: "Check the lockfile" adds no concurrency factor', T, () => {
  assert.equal(concurrency('Check the lockfile'), undefined);
});

test('lockfiles: a Goal "Update Cargo.lock" in a spec adds no concurrency factor', T, () => {
  assert.equal(scoreSpec(ngSpec({ goals: ['Update Cargo.lock'] })).factors.find((f) => f.name === 'concurrency'), undefined);
});

test('lockfiles: "Release the lock in the worker" adds concurrency with weight 1', T, () => {
  assert.equal(concurrency('Release the lock in the worker')?.weight, 1);
});

test('lockfiles: a real lock next to a lockfile mention adds concurrency with weight 1', T, () => {
  assert.equal(concurrency('Update Cargo.lock and release the lock in the worker')?.weight, 1);
});

test('lockfiles: "Fix the race condition in the queue" adds concurrency with weight 1', T, () => {
  assert.equal(concurrency('Fix the race condition in the queue')?.weight, 1);
});

const TITLEIZE_SPEC = ngSpec({
  nonGoals: ['Changing the build or lock files', 'Adding crates, or changing Cargo.toml, Cargo.lock'],
  acceptanceCriteria: [
    { id: 'AC1', scenario: 'registered', given: 'the module', when: 'it is imported', then: "titleize is registered on the module with upstream's signature" },
    { id: 'AC2', scenario: 'signature', given: 'titleize', when: 'it is inspected', then: 'Signature, default and keyword argument match upstream' },
  ],
});

test('titleize port spec: no concurrency or cryptography factor', T, () => {
  const names = scoreSpec(TITLEIZE_SPEC).factors.map((f) => f.name);
  assert.ok(!names.includes('concurrency') && !names.includes('cryptography'), JSON.stringify(names));
});

test('titleize port spec: scores 0 and sizes XS', T, () => {
  const c = scoreSpec(TITLEIZE_SPEC);
  assert.deepEqual([c.score, c.track], [0, 'XS']);
});
