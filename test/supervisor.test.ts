import { test } from 'node:test';
import assert from 'node:assert/strict';
import { complexityScore, estimateTouchedFiles, referencedPaths, scopeRubric } from '../src/agents/supervisor.ts';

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

test('complexity: the setup-probe remediation request is not over-sized by dependency or permission factors', () => {
  const names = factorNames('Add remediation hints for failed setup probes: if Claude Code is missing, tell the user to install Claude Code; if the probe fails with permission denied, suggest checking the folder owner.');
  assert.ok(!names.includes('new dependency'), JSON.stringify(names));
  assert.ok(!names.includes('permissions / access control'), JSON.stringify(names));
});
