import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { stageFooter } from '../src/agents/provenance.ts';

type Ev = Pick<LedgerEvent, 'seq' | 'type' | 'payload'>;
const ev = (seq: number, type: string, payload: Record<string, unknown>): Ev => ({ seq, type, payload });
const T = { timeout: 10_000 };
const FALLBACK = 'This slice was built in an earlier run. Its commits name the stages that made it.';
const PA = 'Agent::"run_1/st_a/test-engineer"';
const PB = 'Agent::"run_1/st_b/developer"';
const EXPECTED = [
  '| Stage | Principal | Contract | Ledger |',
  '|---|---|---|---|',
  '| test-engineer | `Agent::"run_1/st_a/test-engineer"` | `ct_1` | 10–25 |',
  '| developer | `Agent::"run_1/st_b/developer"` | `ct_2`, `ct_3` | 26–40 |',
].join('\n');

const base = (): Ev[] => [
  ev(10, 'stage.started', { stageId: 'st_a', role: 'test-engineer', sliceId: 's1' }),
  ev(11, 'contract.issued', { stageId: 'st_a', contract: { contractId: 'ct_1' } }),
  ev(12, 'identity.issued', { stageId: 'st_a', principal: 'Agent::"run_1/st_a/old"' }),
  ev(13, 'identity.issued', { stageId: 'st_a', principal: PA }),
  ev(25, 'stage.completed', { stageId: 'st_a' }),
  ev(26, 'stage.started', { stageId: 'st_b', role: 'developer', sliceId: 's1' }),
  ev(27, 'contract.issued', { stageId: 'st_b', contract: { contractId: 'ct_2' } }),
  ev(28, 'identity.issued', { stageId: 'st_b', principal: PB }),
  ev(29, 'contract.issued', { stageId: 'st_b', contract: { contractId: 'ct_3' } }),
  ev(30, 'contract.issued', { stageId: 'st_b', contract: { contractId: 'ct_2' } }),
  ev(40, 'stage.completed', { stageId: 'st_b' }),
];

const interleaved = (): Ev[] => [
  ev(1, 'stage.started', { stageId: 'st_x2', role: 'auditor', sliceId: 's2' }),
  ev(2, 'stage.started', { stageId: 'st_null', role: 'planner', sliceId: null }),
  ev(3, 'contract.issued', { stageId: 'st_x2', contract: { contractId: 'ct_s2' } }),
  ev(4, 'identity.issued', { stageId: 'st_x2', principal: 'Agent::"run_1/st_x2/auditor"' }),
  ev(10, 'stage.started', { stageId: 'st_a', role: 'test-engineer', sliceId: 's1' }),
  ev(11, 'contract.issued', { stageId: 'st_a', contract: { contractId: 'ct_1' } }),
  ev(12, 'identity.issued', { stageId: 'st_a', principal: 'Agent::"run_1/st_a/old"' }),
  ev(14, 'stage.started', { stageId: 'st_fail', role: 'reviewer', sliceId: 's1' }),
  ev(15, 'contract.issued', { stageId: 'st_null', contract: { contractId: 'ct_null' } }),
  ev(16, 'identity.issued', { stageId: 'st_null', principal: 'Agent::"run_1/st_null/planner"' }),
  ev(17, 'contract.issued', { stageId: 'st_fail', contract: { contractId: 'ct_fail' } }),
  ev(18, 'identity.issued', { stageId: 'st_fail', principal: 'Agent::"run_1/st_fail/reviewer"' }),
  ev(19, 'identity.issued', { stageId: 'st_a', principal: PA }),
  ev(20, 'stage.failed', { stageId: 'st_fail' }),
  ev(21, 'stage.completed', { stageId: 'st_x2' }),
  ev(22, 'stage.completed', { stageId: 'st_null' }),
  ev(25, 'stage.completed', { stageId: 'st_a' }),
  ev(26, 'stage.started', { stageId: 'st_b', role: 'developer', sliceId: 's1' }),
  ev(27, 'contract.issued', { stageId: 'st_b', contract: { contractId: 'ct_2' } }),
  ev(28, 'stage.started', { stageId: 'st_open', role: 'security', sliceId: 's1' }),
  ev(29, 'contract.issued', { stageId: 'st_open', contract: { contractId: 'ct_open' } }),
  ev(30, 'identity.issued', { stageId: 'st_open', principal: 'Agent::"run_1/st_open/security"' }),
  ev(31, 'identity.issued', { stageId: 'st_b', principal: PB }),
  ev(32, 'contract.issued', { stageId: 'st_b', contract: { contractId: 'ct_3' } }),
  ev(40, 'stage.completed', { stageId: 'st_b' }),
];

test('stageFooter renders one row per completed s1 stage in start order, matching the request example', T, () => {
  assert.equal(stageFooter(base(), 's1'), EXPECTED);
});

test('stageFooter uses the last identity.issued principal and de-duplicated contract ids', T, () => {
  const out = stageFooter(base(), 's1');
  assert.ok(!out.includes('run_1/st_a/old'));
  assert.ok(out.includes('| `ct_2`, `ct_3` |'));
});

test('stageFooter orders rows by stage start, not completion', T, () => {
  const events = [
    ev(1, 'stage.started', { stageId: 'p', role: 'first', sliceId: 's1' }),
    ev(2, 'stage.started', { stageId: 'q', role: 'second', sliceId: 's1' }),
    ev(3, 'contract.issued', { stageId: 'p', contract: { contractId: 'ct_p' } }),
    ev(4, 'identity.issued', { stageId: 'p', principal: 'Agent::"p"' }),
    ev(5, 'contract.issued', { stageId: 'q', contract: { contractId: 'ct_q' } }),
    ev(6, 'identity.issued', { stageId: 'q', principal: 'Agent::"q"' }),
    ev(7, 'stage.completed', { stageId: 'q' }),
    ev(8, 'stage.completed', { stageId: 'p' }),
  ];
  const expected = [
    '| Stage | Principal | Contract | Ledger |',
    '|---|---|---|---|',
    '| first | `Agent::"p"` | `ct_p` | 1–8 |',
    '| second | `Agent::"q"` | `ct_q` | 2–7 |',
  ].join('\n');
  assert.equal(stageFooter(events, 's1'), expected);
});

test('stageFooter ignores other slices, null slices, failed and unfinished stages even when interleaved', T, () => {
  assert.equal(stageFooter(interleaved(), 's1'), EXPECTED);
});

test('stageFooter leaks no role, principal or contract id from excluded stages', T, () => {
  const out = stageFooter(interleaved(), 's1');
  for (const s of ['auditor', 'planner', 'reviewer', 'security', 'ct_s2', 'ct_null', 'ct_fail', 'ct_open', 'st_x2', 'st_null', 'st_fail', 'st_open']) {
    assert.ok(!out.includes(s), `unexpected ${s}`);
  }
});

test('stageFooter shows no event fields other than role, principal, contractId and seq', T, () => {
  const mark = (name: string) => `MARKER_${name}_value`;
  const events = [
    ev(10, 'stage.started', { stageId: 'st_a', role: 'test-engineer', sliceId: 's1', branch: mark('branch') }),
    ev(11, 'contract.issued', { stageId: 'st_a', role: 'test-engineer', driver: mark('driver'), contract: { contractId: 'ct_1', purpose: mark('purpose'), tools: [mark('tool')] } }),
    ev(13, 'identity.issued', { stageId: 'st_a', role: 'test-engineer', principal: PA, credentialId: mark('cred'), claims: { scope: mark('claims') } }),
    ev(25, 'stage.completed', { stageId: 'st_a', summary: mark('summary') }),
  ];
  const out = stageFooter(events, 's1');
  assert.ok(!out.includes('MARKER_'));
  assert.ok(!out.includes('st_a`') && !out.includes('| st_a'));
  assert.equal(out, [EXPECTED.split('\n')[0], EXPECTED.split('\n')[1], EXPECTED.split('\n')[2]].join('\n'));
});

test('stageFooter returns the fallback for an empty event list', T, () => {
  assert.equal(stageFooter([], 's1'), FALLBACK);
});

test('stageFooter returns the fallback when only other slices have stages', T, () => {
  const events = [
    ev(1, 'stage.started', { stageId: 'x', role: 'developer', sliceId: 's2' }),
    ev(2, 'identity.issued', { stageId: 'x', principal: 'Agent::"x"' }),
    ev(3, 'stage.completed', { stageId: 'x' }),
    ev(4, 'stage.started', { stageId: 'y', role: 'planner', sliceId: null }),
    ev(5, 'stage.completed', { stageId: 'y' }),
  ];
  assert.equal(stageFooter(events, 's1'), FALLBACK);
});

test('stageFooter returns the fallback when every s1 stage failed or never completed', T, () => {
  const events = [
    ev(1, 'stage.started', { stageId: 'f', role: 'developer', sliceId: 's1' }),
    ev(2, 'contract.issued', { stageId: 'f', contract: { contractId: 'ct_f' } }),
    ev(3, 'stage.failed', { stageId: 'f' }),
    ev(4, 'stage.started', { stageId: 'o', role: 'reviewer', sliceId: 's1' }),
  ];
  assert.equal(stageFooter(events, 's1'), FALLBACK);
});

test('stageFooter gives the same result for an array and a generator', T, () => {
  const fromArray = stageFooter(base(), 's1');
  function* gen() { yield* base(); }
  assert.equal(stageFooter(gen(), 's1'), fromArray);
  assert.equal(fromArray, EXPECTED);
});

test('stageFooter does not mutate its input events', T, () => {
  const events = base();
  const before = structuredClone(events);
  stageFooter(events, 's1');
  assert.deepEqual(events, before);
});
