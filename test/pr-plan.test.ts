import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prPlan } from '../src/agents/pipeline.ts';

const B = (id: string) => `factory/wk/${id.toLowerCase()}`;

test('a dependent slice PR targets its dependency branch, not the default branch', () => {
  const slices = [{ id: 'S1', dependsOn: [] }, { id: 'S2', dependsOn: ['S1'] }];
  const branches = slices.map((s) => B(s.id));
  assert.deepEqual(prPlan(slices, branches, new Set(branches), 'master').map((p) => [p.index, p.base]), [[0, 'master'], [1, B('S1')]]);
});

test('dependencies are opened first even when the architect lists them later', () => {
  const slices = [{ id: 'S2', dependsOn: ['S1'] }, { id: 'S1', dependsOn: [] }, { id: 'S3', dependsOn: [] }];
  const branches = slices.map((s) => B(s.id));
  assert.deepEqual(prPlan(slices, branches, new Set(branches), 'master').map((p) => slices[p.index].id), ['S1', 'S2', 'S3']);
});

test('a slice whose dependency failed to push falls back to the default branch; unpushed slices get no PR', () => {
  const slices = [{ id: 'S1', dependsOn: [] }, { id: 'S2', dependsOn: ['S1'] }];
  const branches = slices.map((s) => B(s.id));
  assert.deepEqual(prPlan(slices, branches, new Set([B('S2')]), 'master').map((p) => [slices[p.index].id, p.base]), [['S2', 'master']]);
});

test('a dependency cycle does not loop forever', () => {
  const slices = [{ id: 'S1', dependsOn: ['S2'] }, { id: 'S2', dependsOn: ['S1'] }];
  const branches = slices.map((s) => B(s.id));
  assert.equal(prPlan(slices, branches, new Set(branches), 'master').length, 2);
});
