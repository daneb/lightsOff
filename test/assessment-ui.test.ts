import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assessmentState, factsLine, retryAssessment } from '../web/src/assessment.ts';

const T = { timeout: 10_000 };
const assessment = { summary: 'went fine' };
const facts = { costUsd: 2.82, durationMs: 250000, changedLines: 135, gatesPassed: 26, gatesFailed: 1, tripwires: 0, reruns: {} };

test('AC1: an assessment takes precedence over an assessment error', T, () => {
  const run = { status: 'completed', assessment, assessmentError: 'boom' };
  assert.equal(assessmentState(run), 'ready');
});

test('AC2: a completed run with an assessment is ready', T, () => {
  const run = { status: 'completed', assessment };
  assert.equal(assessmentState(run), 'ready');
});

test('AC3: a run with only an assessment error is failed', T, () => {
  const run = { status: 'completed', assessmentError: 'boom' };
  assert.equal(assessmentState(run), 'failed');
});

test('AC4: a running run with no assessment data is pending', T, () => {
  const run = { status: 'running' };
  assert.equal(assessmentState(run), 'pending');
});

test('AC4: a queued run with no assessment data is pending', T, () => {
  const run = { status: 'queued' };
  assert.equal(assessmentState(run), 'pending');
});

test('AC4: an awaiting-approval run with no assessment data is pending', T, () => {
  const run = { status: 'awaiting-approval' };
  assert.equal(assessmentState(run), 'pending');
});

test('AC5: a completed run with no assessment data is none', T, () => {
  const run = { status: 'completed' };
  assert.equal(assessmentState(run), 'none');
});

test('AC6: a run abandoned by a restart with no assessment data is none', T, () => {
  const run = { status: 'failed', abandonReason: 'factory restarted during run' };
  assert.equal(assessmentState(run), 'none');
});

test('AC7: factsLine includes cost, lines, gates and tripwires on a single line', T, () => {
  const line = factsLine(facts);
  assert.ok(!line.includes('\n'));
  assert.ok(line.includes('$2.82'));
  assert.ok(line.includes('135 lines'));
  assert.ok(line.includes('26/27 gates'));
  assert.ok(line.includes('0 tripwires'));
});

test('AC7: factsLine includes the duration when present', T, () => {
  assert.ok(factsLine(facts).includes('4m 10s'));
});

test('AC8: factsLine without a duration keeps the facts and drops the duration part', T, () => {
  const line = factsLine({ ...facts, durationMs: null });
  assert.ok(line.includes('$2.82'));
  assert.ok(line.includes('135 lines'));
  assert.ok(line.includes('26/27 gates'));
  assert.ok(line.includes('0 tripwires'));
  assert.doesNotMatch(line, /\d+m\b|\d+s\b/);
  assert.doesNotMatch(line, /([·|•,\-–—])\s*\1/);
  assert.doesNotMatch(line, /^\s*[·|•,\-–—]|[·|•,\-–—]\s*$/);
});

test('AC9: retryAssessment posts once to the run assessment path and resolves ok', T, async () => {
  const calls: unknown[][] = [];
  const stubPost = async (path: string, body?: unknown) => { calls.push([path, body]); return {}; };
  const result = await retryAssessment(stubPost, 'X');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/runs/X/assessment');
  assert.deepEqual(result, { ok: true });
});

test('AC10: retryAssessment resolves to an error result when post rejects (409)', T, async () => {
  const stubPost = async () => { throw new Error('conflict'); };
  const result = await retryAssessment(stubPost, 'X');
  assert.deepEqual(result, { ok: false, error: 'conflict' });
});

const runTsx = readFileSync(new URL('../web/src/views/Run.tsx', import.meta.url), 'utf8');

test('AC11: Run.tsx imports from the assessment module', T, () => {
  assert.match(runTsx, /from '\.\.\/assessment(\.ts)?'/);
});

test('AC11/AC14: Run.tsx uses assessmentState, factsLine and retryAssessment', T, () => {
  assert.match(runTsx, /assessmentState\(/);
  assert.match(runTsx, /factsLine\(/);
  assert.match(runTsx, /retryAssessment\(/);
});

test('AC11/AC13: Run.tsx contains the Assessment panel section headings', T, () => {
  assert.ok(runTsx.includes('Went well'));
  assert.ok(runTsx.includes('Went wrong'));
  assert.ok(runTsx.includes('Actions'));
});

test('AC11/AC14: Run.tsx contains the Retry assessment button text', T, () => {
  assert.ok(runTsx.includes('Retry assessment'));
});

test('AC13: the Assessment panel is placed above the Audit panel', T, () => {
  const assessmentAt = runTsx.search(/<Panel\s+title=[^\n]{0,30}Assessment/);
  const auditAt = runTsx.search(/<Panel\s+title=[^\n]{0,30}Audit/);
  assert.ok(assessmentAt >= 0);
  assert.ok(assessmentAt < auditAt);
});

test('AC15: the pending Assessment panel explains when the run is assessed', T, () => {
  assert.ok(runTsx.includes('Assessed when the run ends.'));
});
