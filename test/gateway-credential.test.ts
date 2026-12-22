import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { stageClaims } from '../src/agents/runtime.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { issue } from '../src/contracts/contract.ts';
import { contractFor } from '../src/contracts/roles.ts';
import type { RepoSpec } from '../src/contracts/schemas.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import { CredentialIssuer } from '../src/sandbox/credential.ts';
import { agentRepo } from '../src/sandbox/runs.ts';

const T = { timeout: 10_000 };
const NOW = 1_700_000_000_000;

const repo = { id: 'r', name: 'r', path: '/r', testCommand: 'npm test', sourceGlobs: ['src/**'], testGlobs: ['test/**'] } as unknown as RepoSpec;
const contract = issue(contractFor('developer', { config: DEFAULT_CONFIG, repo: agentRepo(repo) }), { runId: 'run_abc', stageId: 'st_dev', workId: 'wk_1' });
const inv = { stream: 'run:abc', stageId: 'st_dev', issuedFor: contract.issuedFor, track: 'standard', sliceId: 'S1' };

const freshDeps = () => {
  const config = structuredClone({ ...DEFAULT_CONFIG, home: join(mkdtempSync(join(tmpdir(), 'lightsoff-gwcred-')), '.factory') });
  return createDeps(config, { mock: new MockDriver(0) });
};

test('createDeps: returns a CredentialIssuer as deps.credentials', T, () => {
  const deps = freshDeps();
  assert.ok(deps.credentials instanceof CredentialIssuer);
});

test('createDeps: deps.credentials verifies a credential it issued', T, () => {
  const deps = freshDeps();
  const cred = deps.credentials.issue(stageClaims(inv, contract, 'mock', false, [], NOW));
  const r = deps.credentials.verify(cred.token, { stageId: 'st_dev', now: NOW + 1 });
  assert.equal(r.ok, true);
});

test('createDeps: credentials from one process-wide issuer are refused by another deps instance', T, () => {
  const a = freshDeps();
  const b = freshDeps();
  const cred = a.credentials.issue(stageClaims(inv, contract, 'mock', false, [], NOW));
  const r = b.credentials.verify(cred.token, { stageId: 'st_dev', now: NOW + 1 });
  assert.deepEqual(r, { ok: false, reason: 'bad-tag' });
});

test('createDeps: deps.credentials stays the same instance for the life of the deps', T, () => {
  const deps = freshDeps();
  assert.equal(deps.credentials, deps.credentials);
  assert.notEqual(deps.credentials, freshDeps().credentials);
});

test('stageClaims: two calls with identical arguments differ only in nonce', T, () => {
  const a = stageClaims(inv, contract, 'mock', false, ['src/x'], NOW);
  const b = stageClaims(inv, contract, 'mock', false, ['src/x'], NOW);
  assert.deepEqual({ ...a, nonce: undefined }, { ...b, nonce: undefined });
});

test('stageClaims: two calls with identical arguments give different non-empty nonces', T, () => {
  const a = stageClaims(inv, contract, 'mock', false, [], NOW);
  const b = stageClaims(inv, contract, 'mock', false, [], NOW);
  assert.equal(typeof a.nonce, 'string');
  assert.ok((a.nonce ?? '').length > 0);
  assert.notEqual(a.nonce, b.nonce);
});

test('stageClaims: credentials issued from two identical calls have different ids and tokens', T, () => {
  const issuer = new CredentialIssuer();
  const a = issuer.issue(stageClaims(inv, contract, 'mock', false, [], NOW));
  const b = issuer.issue(stageClaims(inv, contract, 'mock', false, [], NOW));
  assert.notEqual(a.credentialId, b.credentialId);
  assert.notEqual(a.token, b.token);
});

test('stageClaims: fills the claims from the invocation, contract and arguments', T, () => {
  const c = stageClaims(inv, contract, 'mock', true, ['src/x'], NOW);
  assert.deepEqual({ ...c, nonce: undefined }, {
    runId: 'run_abc', stageId: 'st_dev', workId: 'wk_1', role: 'developer', driver: 'mock', looseShell: true,
    contractId: contract.contractId, contractHash: contract.hash, track: 'standard', sliceId: 'S1', grants: ['src/x'],
    nonce: undefined, issuedAt: NOW, expiresAt: NOW + contract.budgets.timeoutMs + 60_000,
  });
});

test('stageClaims: without issuedFor.runId the runId is the stream name with unsafe characters replaced', T, () => {
  const c = stageClaims({ stream: 'run:a/b c', stageId: 'st_dev', issuedFor: {} }, contract, 'mock', false, [], NOW);
  assert.equal(c.runId, 'run_a_b_c');
  assert.equal(c.workId, '');
  assert.equal(c.track, '');
});
