import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { issueRefusal, pickerOn, pickIssue, type PickerFacts, type PickerLimits } from '../src/agents/picker.ts';
import type { BacklogItem } from '../src/agents/backlog.ts';
import type { IssueLink } from '../src/safety/merge-policy.ts';

const T = { timeout: 10_000 };
const item = (number: number, labels: string[]): BacklogItem => ({
  number, title: `issue ${number}`, url: `https://github.com/acme/app/issues/${number}`,
  createdAt: '2026-01-01T00:00:00Z', author: 'dev', labels, triaged: true,
});
const limits: PickerLimits = { label: 'ready', maxUsdPerDay: 20, maxWaiting: 3, maxFailuresInARow: 2 };
const facts: PickerFacts = { readOnly: false, held: false, busy: false, spentUsd: 0, waiting: 0, failuresInARow: 0, taken: [] };
const items = [item(5, ['ready'])];
const pick = (f: Partial<PickerFacts> = {}, l: Record<string, unknown> = {}, its: BacklogItem[] = items) =>
  pickIssue(its, { ...limits, ...l } as PickerLimits, { ...facts, ...f });
const W = {
  ro: { wait: 'the factory is read-only' },
  fail: { wait: 'failed issues in a row: 2' },
  held: { wait: 'starting work is paused for a usage limit, billing or a sign-in' },
  busy: { wait: 'a picked issue is still in progress' },
  waiting: { wait: 'waiting for a person: 3' },
  spent: { wait: 'spent $20.00 of $20.00 in the last 24 hours' },
  none: { wait: 'no open issue is labelled "ready"' },
};
const invalid = (field: string) => ({ wait: `the picker setting ${field} is not valid` });

test('DEFAULT_CONFIG.picker has the documented defaults and field types', T, () => {
  const p: { repos: Record<string, boolean>; label: string; maxUsdPerDay: number; maxWaiting: number; maxFailuresInARow: number; pollMs: number } = DEFAULT_CONFIG.picker;
  const back: FactoryConfig['picker'] = p;
  assert.deepEqual(back, { repos: {}, label: 'ready', maxUsdPerDay: 20, maxWaiting: 3, maxFailuresInARow: 2, pollMs: 300_000 });
});

test('pickerOn is true only for an own repos property set to exactly true', T, () => {
  const cfg = (repos: Record<string, unknown>) => ({ picker: { ...DEFAULT_CONFIG.picker, repos: repos as Record<string, boolean> } });
  assert.equal(pickerOn(DEFAULT_CONFIG, 'acme/app'), false);
  assert.equal(pickerOn(DEFAULT_CONFIG, 'constructor'), false);
  assert.equal(pickerOn(DEFAULT_CONFIG, 'toString'), false);
  assert.equal(pickerOn(cfg({ a: true }), 'constructor'), false);
  assert.equal(pickerOn(cfg({ a: true }), 'toString'), false);
  assert.equal(pickerOn(cfg({ a: false }), 'a'), false);
  assert.equal(pickerOn(cfg({ a: true }), 'b'), false);
  assert.equal(pickerOn(cfg({ a: 1 }), 'a'), false);
  assert.equal(pickerOn(cfg({ a: 'true' }), 'a'), false);
  assert.equal(pickerOn(cfg({ a: true }), 'a'), true);
});

test('each pickIssue row gives its exact result on its own', T, () => {
  assert.deepEqual(pick({}, { label: '' }), invalid('label'));
  assert.deepEqual(pick({ readOnly: true }), W.ro);
  assert.deepEqual(pick({ failuresInARow: 2 }), W.fail);
  assert.deepEqual(pick({ held: true }), W.held);
  assert.deepEqual(pick({ busy: true }), W.busy);
  assert.deepEqual(pick({ waiting: 3 }), W.waiting);
  assert.deepEqual(pick({ spentUsd: 20 }), W.spent);
  assert.deepEqual(pick({}, {}, [item(1, ['other'])]), W.none);
  assert.deepEqual(pick({}, { label: 'go' }, [item(1, ['other'])]), { wait: 'no open issue is labelled "go"' });
  assert.deepEqual(pick(), { issue: 5 });
});

test('the spend row formats both amounts with two decimals', T, () => {
  assert.deepEqual(pick({ spentUsd: 25.5 }, { maxUsdPerDay: 20.125 }), { wait: 'spent $25.50 of $20.13 in the last 24 hours' });
});

test('the earliest applicable row wins', T, () => {
  assert.deepEqual(pick({ readOnly: true }, { label: '' }), invalid('label'));
  assert.deepEqual(pick({ readOnly: true, failuresInARow: 2, held: true }), W.ro);
  assert.deepEqual(pick({ failuresInARow: 2, held: true }), W.fail);
  assert.deepEqual(pick({ held: true, busy: true }), W.held);
  assert.deepEqual(pick({ busy: true, waiting: 3 }), W.busy);
  assert.deepEqual(pick({ waiting: 3, spentUsd: 20 }), W.waiting);
  assert.deepEqual(pick({ spentUsd: 20 }, {}, [item(1, ['other'])]), W.spent);
});

test('limits apply at exactly the limit and not one below', T, () => {
  assert.deepEqual(pick({ failuresInARow: 2 }), W.fail);
  assert.deepEqual(pick({ failuresInARow: 1 }), { issue: 5 });
  assert.deepEqual(pick({ waiting: 3 }), W.waiting);
  assert.deepEqual(pick({ waiting: 2 }), { issue: 5 });
  assert.deepEqual(pick({ spentUsd: 20 }), W.spent);
  assert.deepEqual(pick({ spentUsd: 19.99 }), { issue: 5 });
});

test('an invalid label gives row 1 naming label, without throwing', T, () => {
  const bad: unknown[] = ['', '   ', 5, null, undefined, 'factory', 'FACTORY', 'follow-up', 'type:bug', 'Priority:high', 'size:S', 'type:'];
  for (const label of bad) assert.deepEqual(pick({}, { label }), invalid('label'), String(label));
});

test('invalid numeric limits give row 1 naming the field, without throwing', T, () => {
  const cases: [string, unknown[]][] = [
    ['maxUsdPerDay', [0, -1, NaN, Infinity, '5', null]],
    ['maxWaiting', [0, 1.5, -1, NaN, '5', null]],
    ['maxFailuresInARow', [0, 1.5, -1, NaN, '5', null]],
  ];
  for (const [field, values] of cases) {
    for (const v of values) assert.deepEqual(pick({}, { [field]: v }), invalid(field), `${field}=${String(v)}`);
  }
});

test('with several invalid limits the field follows label, maxUsdPerDay, maxWaiting, maxFailuresInARow', T, () => {
  assert.deepEqual(pick({}, { label: '', maxUsdPerDay: 0, maxWaiting: 0, maxFailuresInARow: 0 }), invalid('label'));
  assert.deepEqual(pick({}, { maxUsdPerDay: 0, maxWaiting: 0, maxFailuresInARow: 0 }), invalid('maxUsdPerDay'));
  assert.deepEqual(pick({}, { maxWaiting: 0, maxFailuresInARow: 0 }), invalid('maxWaiting'));
});

test('valid neighbouring limits do not give row 1', T, () => {
  assert.deepEqual(pick({}, { label: 'READY' }), { issue: 5 });
  assert.deepEqual(pick({}, { label: 'typed' }, [item(6, ['typed'])]), { issue: 6 });
  assert.deepEqual(pick({}, { label: 'factory-ok' }, [item(7, ['factory-ok'])]), { issue: 7 });
  assert.deepEqual(pick({}, { maxUsdPerDay: 0.01 }), { issue: 5 });
  assert.deepEqual(pick({}, { maxWaiting: 1, maxFailuresInARow: 1 }), { issue: 5 });
});

test('non-finite facts count as over their limit and never lead to a pick', T, () => {
  const waitText = (f: Partial<PickerFacts>) => {
    const r = pick(f);
    return 'wait' in r ? r.wait : `picked ${r.issue}`;
  };
  assert.match(waitText({ failuresInARow: NaN }), /^failed issues in a row: /);
  assert.match(waitText({ failuresInARow: Infinity }), /^failed issues in a row: /);
  assert.match(waitText({ waiting: NaN }), /^waiting for a person: /);
  assert.match(waitText({ waiting: Infinity }), /^waiting for a person: /);
  assert.match(waitText({ spentUsd: NaN }), /^spent \$.* of \$20\.00 in the last 24 hours$/);
  assert.match(waitText({ spentUsd: Infinity }), /^spent \$.* of \$20\.00 in the last 24 hours$/);
  assert.deepEqual(pick({ readOnly: true, spentUsd: NaN }), W.ro);
});

test('taken and unlabelled issues are skipped and label match ignores case', T, () => {
  const list = [item(1, ['ready']), item(2, ['bug']), item(3, ['Ready']), item(4, ['ready'])];
  assert.deepEqual(pick({ taken: [1] }, {}, list), { issue: 3 });
  assert.deepEqual(pick({ taken: [1, 3, 4] }, {}, list), W.none);
  assert.deepEqual(pick({}, {}, [item(2, ['bug'])]), W.none);
});

test('pickIssue keeps item order and does not change its arguments', T, () => {
  const list = [item(9, ['x', 'ready']), item(2, ['ready'])];
  const l = { ...limits };
  const f = { ...facts, taken: [100] };
  const before = structuredClone({ list, l, f });
  assert.deepEqual(pickIssue(list, l, f), { issue: 9 });
  assert.deepEqual({ list, l, f }, before);
});

test('issueRefusal refuses non-collaborators first, then prompt-injection markers', T, () => {
  const link = (authorAssociation: string, injection: string[] = []): IssueLink =>
    ({ repo: 'acme/app', number: 7, url: 'https://github.com/acme/app/issues/7', authorAssociation, injection });
  const notCollab = "the issue's author is not a repo collaborator";
  const injected = 'the issue text contains prompt-injection markers';
  assert.equal(issueRefusal(link('CONTRIBUTOR')), notCollab);
  assert.equal(issueRefusal(link('NONE')), notCollab);
  assert.equal(issueRefusal(link('')), notCollab);
  assert.equal(issueRefusal(link('NONE', ['ignore previous'])), notCollab);
  assert.equal(issueRefusal(link('OWNER', ['ignore previous'])), injected);
  assert.equal(issueRefusal(link('member', ['x'])), injected);
  assert.equal(issueRefusal(link('OWNER')), undefined);
  assert.equal(issueRefusal(link('MEMBER')), undefined);
  assert.equal(issueRefusal(link('COLLABORATOR')), undefined);
  assert.equal(issueRefusal(link('owner')), undefined);
  assert.equal(issueRefusal(link('member')), undefined);
  assert.equal(issueRefusal(link('collaborator')), undefined);
});
