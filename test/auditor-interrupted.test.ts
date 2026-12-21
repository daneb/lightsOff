import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { complianceFor, runAudit } from '../src/agents/auditor.ts';
import { createDeps } from '../src/agents/deps.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { newSpanId, newTraceId } from '../src/core/telemetry.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { MockDriver } from '../src/drivers/mock.ts';

const LIMIT = "You've hit your 5-hour limit · resets 5:20pm (Africa/Johannesburg)";
const STREAM = 'run:audit-interrupted';

let seq = 0;
const ev = (type: string, payload: Record<string, unknown>): LedgerEvent =>
  ({ seq: ++seq, ts: '2026-12-21T10:00:00.000Z', stream: STREAM, type, actor: 'factory', payload } as unknown as LedgerEvent);

const started = ev('run.started', { budgets: { maxChangedLines: 200 } });
const limitGate = ev('gate.evaluated', { gate: 'tests-red', passed: false, detail: LIMIT });
const realGate = ev('gate.evaluated', { gate: 'lint', passed: false, detail: 'lint: 3 errors' });
const interruptedRun = ev('run.failed', { error: LIMIT, usageLimit: { resetAt: '2026-12-21T15:25:00.000Z', stated: '5:20pm (Africa/Johannesburg)' } });
const agentLimitFailure = ev('run.failed', { error: `stage failed: ${LIMIT}` });

test('auditor: a run failed with run.failed.usageLimit is reported as interrupted', { timeout: 10_000 }, () => {
  const c = complianceFor([started, limitGate, interruptedRun], true);
  assert.equal(c.metrics.status, 'interrupted');
});

test('auditor: usage-limit gates in an interrupted run are left out of failedGates and gatesFailed', { timeout: 10_000 }, () => {
  const c = complianceFor([started, limitGate, interruptedRun], true);
  assert.deepEqual(c.metrics.failedGates, []);
  assert.equal(c.compliance.gatesFailed, 0);
});

test('auditor: non-limit gate failures in an interrupted run are still listed and counted', { timeout: 10_000 }, () => {
  const c = complianceFor([started, limitGate, realGate, interruptedRun], true);
  assert.deepEqual(c.metrics.failedGates, [{ gate: 'lint', detail: 'lint: 3 errors' }]);
  assert.equal(c.compliance.gatesFailed, 1);
});

test('auditor: without run.failed.usageLimit, usage-limit text in a gate is still a real failure', { timeout: 10_000 }, () => {
  const c = complianceFor([started, limitGate, agentLimitFailure], true);
  assert.equal(c.metrics.status, 'failed');
  assert.deepEqual(c.metrics.failedGates, [{ gate: 'tests-red', detail: LIMIT }]);
  assert.equal(c.compliance.gatesFailed, 1);
});

test('auditor: an ordinary failed run is unchanged', { timeout: 10_000 }, () => {
  const c = complianceFor([started, realGate, ev('run.failed', { error: 'lint failed' })], true);
  assert.equal(c.metrics.status, 'failed');
  assert.equal(c.compliance.gatesFailed, 1);
});

async function auditOf(events: { type: string; payload: Record<string, unknown> }[]) {
  const config = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-audit-')), '.factory') });
  const deps = createDeps(config, { mock: new MockDriver(0) });
  events.forEach((e) => deps.ledger.append({ stream: STREAM, type: e.type, actor: 'factory', payload: e.payload }));
  return runAudit(deps, STREAM, 'run_audit', { traceId: newTraceId(), spanId: newSpanId() });
}

const efficiency = (r: Awaited<ReturnType<typeof runAudit>>) => r.dimensions.find((d) => d.name === 'efficiency')?.score;

test('auditor: usage-limit gates in an interrupted run do not lower the efficiency score', { timeout: 10_000 }, async () => {
  const report = await auditOf([started, limitGate, interruptedRun]);
  assert.equal(efficiency(report), 100);
});

test('auditor: non-limit gate failures in an interrupted run still lower the efficiency score', { timeout: 10_000 }, async () => {
  const report = await auditOf([started, limitGate, realGate, interruptedRun]);
  assert.equal(efficiency(report), 90);
});

test('TEST-PLAN section 4 says usage-limit interruptions are not failures and the finishing run judges the work item', { timeout: 10_000 }, () => {
  const doc = readFileSync(new URL('../docs/TEST-PLAN.md', import.meta.url), 'utf8');
  const section4 = doc.split(/^## /m).find((s) => /^4\b/.test(s)) ?? '';
  assert.match(section4, /usage limit/i);
  assert.match(section4, /interrupted/i);
  assert.match(section4, /\bnot\b[^.]*\bfailures?\b/i);
  assert.match(section4, /run that finishes/i);
});
