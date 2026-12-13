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
