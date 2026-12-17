import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ledger } from '../src/core/ledger.ts';
import { Projector } from '../src/core/projections.ts';
import { assessRun } from '../src/core/assessment.ts';

const S = 'run:r1';
const seed = () => {
  const l = new Ledger(':memory:');
  const live = new Projector();
  l.subscribe((e) => live.apply(e));
  l.append({ stream: S, type: 'run.started', actor: 'factory', payload: { workId: 'w1', repoId: 'repo', track: 'B', traceId: 't', stages: ['developer'] } });
  l.append({ stream: S, type: 'stage.started', actor: 'factory', payload: { stageId: 'd1', role: 'developer', sliceId: 'S1' } });
  l.append({ stream: S, type: 'stage.completed', actor: 'factory', payload: { stageId: 'd1', diff: { files: 1, lines: 3 } } });
  l.append({ stream: S, type: 'run.completed', actor: 'factory', payload: { status: 'completed' } });
  const assessment = assessRun(live.state.runs.r1!);
  l.append({ stream: S, type: 'run.assessed', actor: 'factory', payload: assessment as unknown as Record<string, unknown> });
  return { l, live };
};

test('AC10: rebuilding projections keeps the run assessment and its single run.assessed', { timeout: 10_000 }, () => {
  const { l, live } = seed();
  const before = structuredClone(live.state.runs.r1!.assessment);
  const rebuilt = new Projector().applyAll(l.all()).state.runs.r1!;
  assert.ok(rebuilt.assessment, 'RunView.assessment should be present');
  assert.equal(l.stream(S).filter((e) => e.type === 'run.assessed').length, 1);
  assert.deepEqual(rebuilt.assessment, before);
  l.close();
});

test('AC22: ledger with run.assessed and run.assessment.failed still verifies and keeps old payloads', { timeout: 10_000 }, () => {
  const { l } = seed();
  l.append({ stream: 'run:r2', type: 'run.assessment.failed', actor: 'factory', payload: { version: 1, error: 'boom' } });
  assert.equal(l.verifyChain().ok, true);
  assert.deepEqual(l.stream(S).find((e) => e.type === 'run.completed')!.payload, { status: 'completed' });
  assert.ok(new Projector().applyAll(l.all()).state.runs.r1!.assessment);
  l.close();
});
