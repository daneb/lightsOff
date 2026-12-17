import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { newSpanId, newTraceId } from '../src/core/telemetry.ts';
import { issue } from '../src/contracts/contract.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { PLAYBOOKS } from '../src/contracts/playbooks.ts';
import { TriageAssessment } from '../src/contracts/schemas.ts';
import { buildContext } from '../src/agents/context.ts';
import { createDeps } from '../src/agents/deps.ts';
import { runAgent } from '../src/agents/runtime.ts';
import { MockDriver } from '../src/drivers/mock.ts';

test('the triager has no tools, no files, no shell, and sees only the issue and the repo profile', () => {
  const c = contractFor('triager', { config: DEFAULT_CONFIG });
  assert.deepEqual([c.tools.allow, c.fs.read, c.fs.write, c.shell, c.network], [[], [], [], [], 'driver-only']);
  assert.deepEqual([c.inputs, c.output, c.gates], [['issue', 'repo-profile'], 'TriageAssessment', ['schema']]);
  assert.equal(c.budgets.maxChangedLines, 0);
  const ctx = buildContext(issue(c, {}), { issue: 'Crash on empty input', 'repo-map': ['src/a.ts'] }, 'Triage this issue.');
  assert.deepEqual([ctx.provided, ctx.withheld], [['issue'], ['repo-map']]);
  assert.match(PLAYBOOKS.triager, /untrusted/);
});

test('a triage assessment must use the fixed types, priorities and sizes', () => {
  assert.ok(TriageAssessment.safeParse({ type: 'bug', priority: 'P1', size: 'S', rationale: 'Crash on empty input.' }).success);
  for (const bad of [{ type: 'epic' }, { priority: 'P4' }, { size: 'XXL' }, { rationale: undefined }]) {
    assert.ok(!TriageAssessment.safeParse({ type: 'bug', priority: 'P1', size: 'S', rationale: 'r', ...bad }).success, JSON.stringify(bad));
  }
});

test('a triager stage runs under its contract and returns a validated assessment', async () => {
  const deps = createDeps({ ...structuredClone(DEFAULT_CONFIG), home: join(mkdtempSync(join(tmpdir(), 'lightsoff-triage-')), '.factory') }, { mock: new MockDriver(0) });
  deps.config.drivers.default = 'mock';
  const triage = { type: 'bug', priority: 'P2', size: 'XS', rationale: 'Off-by-one in the parser.' };
  const out = await runAgent<TriageAssessment>(deps, {
    contract: contractFor('triager', { config: deps.config }), stream: 'backlog:test', stageId: 'tr_1',
    trace: { traceId: newTraceId(), spanId: newSpanId() }, task: 'Triage this issue.',
    artifacts: { issue: '#4 Off-by-one when parsing "1h"', 'repo-profile': { id: 'r' } }, hints: { triage }, issuedFor: {},
  });
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(out.output, triage);
  assert.ok(deps.ledger.stream('backlog:test').some((e) => e.type === 'contract.issued' && (e.payload as { role: string }).role === 'triager'));
});
