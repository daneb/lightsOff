import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { Projector } from '../src/core/projections.ts';
import type { IssueLink } from '../src/safety/merge-policy.ts';

const T = { timeout: 10_000 };
const LINK: IssueLink = { repo: 'owner/name', number: 42, url: 'https://github.com/owner/name/issues/42', authorAssociation: 'OWNER', injection: [] };
const created = (payload: Record<string, unknown>) =>
  ({ seq: 1, ts: '2026-01-01T00:00:00.000Z', stream: 'work:wk_1', type: 'work.created', actor: 'user', payload: { title: 'Fix it', request: 'r', repoId: 'R', mode: 'spec', grants: [], ...payload } }) as unknown as LedgerEvent;

test('a work.created event with an issue link projects that link onto the work item', T, () => {
  const p = new Projector().applyAll([created({ issue: LINK })]);
  assert.deepEqual(p.state.works.wk_1.issue, LINK);
});

test('a work.created event without an issue leaves the work item issue undefined and other fields unchanged', T, () => {
  const { issue, ...rest } = new Projector().applyAll([created({})]).state.works.wk_1;
  assert.equal(issue, undefined);
  assert.deepEqual(rest, { id: 'wk_1', title: 'Fix it', repoId: 'R', status: 'scoping', createdAt: '2026-01-01T00:00:00.000Z', messages: [], specAccepted: false, runIds: [], grants: [] });
});
