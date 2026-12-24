import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chainGate } from '../src/safety/gates.ts';
import * as auditor from '../src/agents/auditor.ts';
import { runAudit } from '../src/agents/auditor.ts';
import { createDeps } from '../src/agents/deps.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { newSpanId, newTraceId } from '../src/core/telemetry.ts';
import { MockDriver } from '../src/drivers/mock.ts';

const T = { timeout: 10_000 };
const OK = { ok: true, count: 99 };
const RUN = 'run_x';
type Ev = { seq: number; stream: string; type: string; payload: Record<string, unknown> };
const loaded = (seq: number, h: string, stream = 'factory'): Ev => ({ seq, stream, type: 'policy.loaded', payload: { policyHash: h } });
const contract = (seq: number, h?: string): Ev => ({ seq, stream: RUN, type: 'contract.issued', payload: h ? { stageId: 's', policyHash: h } : { stageId: 's' } });
const identity = (seq: number, h?: string): Ev => ({ seq, stream: RUN, type: 'identity.issued', payload: h ? { claims: { role: 'r', policyHash: h } } : { claims: { role: 'r' } } });
const noClaims = (seq: number): Ev => ({ seq, stream: RUN, type: 'identity.issued', payload: { role: 'r' } });
const decided = (seq: number, h?: string): Ev => ({ seq, stream: RUN, type: 'policy.decided', payload: h ? { policyHash: h } : {} });
const other = (seq: number, type: string, h: string): Ev => ({ seq, stream: RUN, type, payload: { policyHash: h } });

const passes: [string, Ev[]][] = [
  ['[loaded A, contract.issued A]', [loaded(11, 'hashA'), contract(12, 'hashA')]],
  ['[loaded A, identity.issued claims A]', [loaded(11, 'hashA'), identity(12, 'hashA')]],
  ['[loaded A, policy.decided A]', [loaded(11, 'hashA'), decided(12, 'hashA')]],
  ['[loaded A, contract.issued A, loaded B]', [loaded(11, 'hashA'), contract(12, 'hashA'), loaded(13, 'hashB')]],
  ['[loaded A, loaded B, contract.issued B]', [loaded(11, 'hashA'), loaded(12, 'hashB'), contract(13, 'hashB')]],
  ['[loaded A, contract A, loaded B, identity B, decided B]', [loaded(11, 'hashA'), contract(12, 'hashA'), loaded(13, 'hashB'), identity(14, 'hashB'), decided(15, 'hashB')]],
  ['AC4 [contract.issued without hash, no policy loaded]', [contract(11)]],
  ['AC4 [identity.issued without claims.policyHash, no policy loaded]', [identity(11)]],
  ['AC6 [loaded A seq 5, contract.issued A seq 3]', [loaded(5, 'hashA'), contract(3, 'hashA')]],
  ['AC7 [loaded A, stage.started X, gate.passed X, contract.issued A]', [loaded(11, 'hashA'), other(12, 'stage.started', 'hashX'), other(13, 'gate.passed', 'hashX'), contract(14, 'hashA')]],
];

for (const [name, events] of passes) {
  test(`chainGate passes when every checked event names the policy in force: ${name}`, T, () => {
    const r = chainGate(OK, events);
    assert.equal(r.gate, 'chain-verified');
    assert.equal(r.passed, true);
    assert.equal(r.detail, 'ledger chain intact (99 events)');
  });
}

// [name, events, seq, type, named hash, hash in force]
const fails: [string, Ev[], number, string, string, string][] = [
  ['AC2 [loaded A, contract.issued X]', [loaded(1, 'hashA'), contract(2, 'hashX')], 2, 'contract.issued', 'hashX', 'hashA'],
  ['AC2 [loaded A, loaded B, identity.issued A] (stale)', [loaded(11, 'hashA'), loaded(12, 'hashB'), identity(13, 'hashA')], 13, 'identity.issued', 'hashA', 'hashB'],
  ['AC2 [policy.decided X before any load]', [decided(11, 'hashX')], 11, 'policy.decided', 'hashX', 'none'],
  ['AC2 [contract.issued X, then loaded X]', [contract(11, 'hashX'), loaded(12, 'hashX')], 11, 'contract.issued', 'hashX', 'none'],
  ['AC3 [loaded A, contract.issued without hash]', [loaded(11, 'hashA'), contract(12)], 12, 'contract.issued', 'none', 'hashA'],
  ['AC3 [loaded A, identity.issued without claims.policyHash]', [loaded(11, 'hashA'), identity(12)], 12, 'identity.issued', 'none', 'hashA'],
  ['AC3 [loaded A, identity.issued without claims]', [loaded(11, 'hashA'), noClaims(12)], 12, 'identity.issued', 'none', 'hashA'],
  ['AC3 [loaded A, policy.decided without hash]', [loaded(11, 'hashA'), decided(12)], 12, 'policy.decided', 'none', 'hashA'],
  ['AC4 [policy.decided without hash, no policy loaded]', [decided(11)], 11, 'policy.decided', 'none', 'none'],
  ['AC5 [loaded A on run stream, contract.issued A]', [loaded(11, 'hashA', RUN), contract(12, 'hashA')], 12, 'contract.issued', 'hashA', 'none'],
  ['AC5 [loaded A on factory, loaded B on run_x, contract.issued B]', [loaded(11, 'hashA'), loaded(12, 'hashB', RUN), contract(13, 'hashB')], 13, 'contract.issued', 'hashB', 'hashA'],
  ['AC6 [contract.issued A seq 3, loaded A seq 5]', [contract(3, 'hashA'), loaded(5, 'hashA')], 3, 'contract.issued', 'hashA', 'none'],
];

for (const [name, events, seq, type, named, inForce] of fails) {
  test(`chainGate fails and explains why: ${name}`, T, () => {
    const r = chainGate(OK, events);
    assert.equal(r.gate, 'chain-verified');
    assert.equal(r.passed, false);
    assert.match(r.detail, new RegExp(`\\b${seq}\\b`));
    assert.ok(r.detail.includes(type), r.detail);
    assert.ok(r.detail.includes(named), r.detail);
    assert.ok(r.detail.includes(inForce), r.detail);
  });
}

test('chainGate names both hashes as none when nothing is named or in force (AC4)', T, () => {
  const r = chainGate(OK, [decided(11)]);
  assert.equal(r.detail.match(/\bnone\b/g)?.length, 2, r.detail);
});

const BROKEN = { ok: false, count: 99, brokenAt: 7, reason: 'hash mismatch' };
const brokenCases: [string, Ev[] | undefined][] = [
  ['without events', undefined],
  ['with valid events', [loaded(11, 'hashA'), contract(12, 'hashA')]],
  ['with events that fail the policy check', [contract(11, 'hashX')]],
];

for (const [name, events] of brokenCases) {
  test(`chainGate reports a broken chain with today's message ${name} (AC8)`, T, () => {
    const r = chainGate(BROKEN, events);
    assert.equal(r.gate, 'chain-verified');
    assert.equal(r.passed, false);
    assert.equal(r.detail, 'ledger chain broken at 7: hash mismatch');
  });
}

test('chainGate with an empty events iterable passes like today (AC9)', T, () => {
  const r = chainGate({ ok: true, count: 12 }, []);
  assert.equal(r.passed, true);
  assert.equal(r.detail, 'ledger chain intact (12 events)');
});

function freshDeps() {
  const config = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-policy-gate-')), '.factory') });
  return createDeps(config, { mock: new MockDriver(0) });
}

test('policyEvents returns the factory policy.loaded events and the stream events in ledger order (AC10)', T, () => {
  const deps = freshDeps();
  const add = (stream: string, type: string) => deps.ledger.append({ stream, type, actor: 'factory', payload: { policyHash: 'hashA' } });
  add('factory', 'policy.loaded');
  add('run_s', 'run.started');
  add('factory', 'factory.booted');
  add('run_t', 'run.started');
  add('factory', 'policy.loaded');
  add('run_s', 'stage.started');
  const got = auditor.policyEvents(deps.ledger, 'run_s').map((e) => `${e.stream}/${e.type}`);
  assert.deepEqual(got, ['factory/policy.loaded', 'run_s/run.started', 'factory/policy.loaded', 'run_s/stage.started']);
});

test('pipeline integration step gives the run policy events to the chain-verified gate (AC11)', T, () => {
  const src = readFileSync(new URL('../src/agents/pipeline.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('chainGate(deps.ledger.verifyChain(), policyEvents(deps.ledger, ctx.stream))'));
});

async function auditWithStalePolicy() {
  const deps = freshDeps();
  deps.ledger.append({ stream: 'factory', type: 'policy.loaded', actor: 'factory', payload: { policyHash: 'hashA' } });
  deps.ledger.append({ stream: 'factory', type: 'policy.loaded', actor: 'factory', payload: { policyHash: 'hashB' } });
  deps.ledger.append({ stream: RUN, type: 'run.started', actor: 'factory', payload: { budgets: { maxChangedLines: 200 } } });
  deps.ledger.append({ stream: RUN, type: 'contract.issued', actor: 'agent:supervisor', payload: { stageId: 'st_1', policyHash: 'hashA' } });
  const report = await runAudit(deps, RUN, 'run_x', { traceId: newTraceId(), spanId: newSpanId() });
  const ctxEvent = deps.ledger.stream(RUN).find((e) => e.type === 'context.provided' && e.payload.role === 'auditor');
  const prompt = deps.blobs.get(String(ctxEvent?.payload.contextHash));
  const extract = JSON.parse(prompt.match(/```json\n([\s\S]*?)\n```/)?.[1] ?? '{}') as { chain?: { ok?: boolean; detail?: string } };
  return { report, extract };
}

test('runAudit reports chainOk false when an intact chain holds a run event naming a stale policy (AC12)', T, async () => {
  const { report } = await auditWithStalePolicy();
  assert.equal(report.compliance.chainOk, false);
});

test('runAudit gives the auditor an extract whose chain carries the gate result and policy detail (AC12)', T, async () => {
  const { extract } = await auditWithStalePolicy();
  assert.equal(extract.chain?.ok, false);
  assert.ok(extract.chain?.detail?.includes('contract.issued'), String(extract.chain?.detail));
  assert.ok(extract.chain?.detail?.includes('hashA'), String(extract.chain?.detail));
  assert.ok(extract.chain?.detail?.includes('hashB'), String(extract.chain?.detail));
});
