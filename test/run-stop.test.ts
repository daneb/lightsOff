import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Projector } from '../src/core/projections.ts';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { stopTitle, stopText } from '../web/src/stop.ts';

const T = { timeout: 10_000 };
const TS = '2026-01-01T00:00:00.000Z';
const RESET = '2026-01-01T12:00:00.000Z';
const TIME = new Date(RESET).toLocaleString();
const HELD = `The queue was held until ${TIME}.`;
const BILLING_TITLE = "Interrupted: the Claude subscription can't be used.";
const SIGNIN_TITLE = 'Interrupted: the Claude sign-in has expired.';
const runTsx = readFileSync(new URL('../web/src/views/Run.tsx', import.meta.url), 'utf8');

let seq = 0;
const ev = (stream: string, type: string, payload: Record<string, unknown> = {}): LedgerEvent => {
  seq++;
  return { seq, id: `e${seq}`, ts: TS, stream, type, actor: 'factory', payload, payloadHash: '', prevHash: '', hash: `h${seq}` };
};
const interruptedRun = (id: string, usageLimit: Record<string, unknown>) => [
  ev(`run:${id}`, 'run.started', { workId: 'w1', repoId: 'repo', track: 'B', traceId: 't', stages: [] }),
  ev(`run:${id}`, 'run.failed', { error: 'limit', usageLimit }),
  ev(`run:${id}`, 'run.completed', { status: 'failed', reason: 'limit' }),
];
const fold = (events: LedgerEvent[]) => new Projector().applyAll(events).state;

test('AC1: projection copies usageLimit.kind from run.failed', T, () => {
  const s = fold(interruptedRun('r1', { resetAt: RESET, stated: '5pm', kind: 'billing' }));
  assert.deepEqual(s.runs.r1!.usageLimit, { resetAt: RESET, stated: '5pm', kind: 'billing' });
});

test('AC1: projection omits the kind key when run.failed.usageLimit has no kind', T, () => {
  const s = fold(interruptedRun('r2', { resetAt: RESET, stated: '5pm' }));
  const limit = s.runs.r2!.usageLimit!;
  assert.equal('kind' in limit, false);
  assert.deepEqual(limit, { resetAt: RESET, stated: '5pm' });
});

test('AC1: projection sets stated to null and omits kind when the event has neither', T, () => {
  const s = fold(interruptedRun('r3', { resetAt: RESET }));
  assert.deepEqual(s.runs.r3!.usageLimit, { resetAt: RESET, stated: null });
});

test('AC2: stopTitle maps billing and sign-in to their titles', T, () => {
  assert.equal(stopTitle('billing'), BILLING_TITLE);
  assert.equal(stopTitle('sign-in'), SIGNIN_TITLE);
});

test('AC2: stopTitle returns undefined for undefined and unknown kinds', T, () => {
  assert.equal(stopTitle(undefined), undefined);
  assert.equal(stopTitle('usage-limit'), undefined);
  assert.equal(stopTitle('foo'), undefined);
});

test('AC3: stopText for billing says the queue was held until the reset time, ignoring stated', T, () => {
  assert.equal(stopText('billing', null, RESET), HELD);
  assert.equal(stopText('billing', undefined, RESET), HELD);
  assert.equal(stopText('billing', '5pm', RESET), HELD);
});

test('AC3: stopText for sign-in says the queue was held until the reset time, ignoring stated', T, () => {
  assert.equal(stopText('sign-in', null, RESET), HELD);
  assert.equal(stopText('sign-in', undefined, RESET), HELD);
  assert.equal(stopText('sign-in', '5pm', RESET), HELD);
});

test('AC3: stopText for no or unknown kind prefers the stated reset', T, () => {
  assert.equal(stopText(undefined, '5pm', RESET), 'Resets 5pm.');
  assert.equal(stopText('foo', '5pm', RESET), 'Resets 5pm.');
});

test('AC3: stopText for no or unknown kind falls back to the reset time when stated is null or undefined', T, () => {
  assert.equal(stopText(undefined, null, RESET), `Resets ${TIME}.`);
  assert.equal(stopText(undefined, undefined, RESET), `Resets ${TIME}.`);
  assert.equal(stopText('usage-limit', null, RESET), `Resets ${TIME}.`);
  assert.equal(stopText('foo', undefined, RESET), `Resets ${TIME}.`);
});

test('AC4: stopText returns empty for billing and sign-in when resetAt is missing or malformed', T, () => {
  assert.equal(stopText('billing', null, undefined), '');
  assert.equal(stopText('billing', '5pm', ''), '');
  assert.equal(stopText('sign-in', undefined, 'not-a-date'), '');
  assert.equal(stopText('sign-in', '5pm', undefined), '');
});

test('AC4: stopText returns empty for no or unknown kind without stated when resetAt is missing or malformed', T, () => {
  assert.equal(stopText(undefined, null, undefined), '');
  assert.equal(stopText(undefined, undefined, ''), '');
  assert.equal(stopText('foo', null, 'not-a-date'), '');
});

test('AC4: stopText still returns the stated reset when resetAt is missing or malformed', T, () => {
  assert.equal(stopText(undefined, '5pm', undefined), 'Resets 5pm.');
  assert.equal(stopText('foo', '5pm', 'not-a-date'), 'Resets 5pm.');
});

test('AC5: Run.tsx renders the banner title and text through stopTitle and stopText', T, () => {
  assert.ok(runTsx.includes("stopTitle(r.usageLimit?.kind) ?? 'Interrupted: driver usage limit.'"));
  assert.ok(runTsx.includes('stopText(r.usageLimit?.kind, r.usageLimit?.stated, r.usageLimit?.resetAt)'));
});

test('AC5: Run.tsx no longer formats r.usageLimit with toLocaleString and keeps the superseding link', T, () => {
  assert.doesNotMatch(runTsx, /r\.usageLimit[^\n]*toLocaleString/);
  assert.ok(runTsx.includes('r.supersededBy'));
});
