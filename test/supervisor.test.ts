import { test } from 'node:test';
import assert from 'node:assert/strict';
import { complexityScore, scopeRubric } from '../src/agents/supervisor.ts';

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
  assert.equal(complexityScore('Add slugify helper. Given x then y.', undefined, 10).track, 'XS');
  const c = complexityScore('Change login session tokens to JWT with encryption, add a database migration and a new public API endpoint with RBAC permissions', undefined, 10);
  assert.ok(['L', 'XL'].includes(c.track), c.track);
  assert.ok(c.factors.some((f) => f.name.startsWith('authentication')));
});
