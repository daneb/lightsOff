import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { holdBanner } from '../web/src/hold.ts';

const T = { timeout: 10_000 };
const commandTsx = readFileSync(new URL('../web/src/views/Command.tsx', import.meta.url), 'utf8');
const limitBanner = { title: 'Paused: driver usage limit.', text: 'Queued work starts again at 10:30:00 AM.' };

test('AC1: holdBanner for billing returns the subscription title, payment text and billing link', T, () => {
  assert.deepEqual(holdBanner('billing', '10:30:00 AM'), {
    title: "Paused: Claude subscription can't be used.",
    text: 'Usually a payment is past due. The factory tries again at 10:30:00 AM.',
    link: { label: 'Check billing', href: 'https://claude.ai/settings/billing' },
  });
});

test('AC1: holdBanner for billing puts the time string into the text exactly as given', T, () => {
  assert.equal(holdBanner('billing', '22:05').text, 'Usually a payment is past due. The factory tries again at 22:05.');
});

test("AC2: holdBanner for 'limit' returns the usage-limit banner without a link key", T, () => {
  const result = holdBanner('limit', '10:30:00 AM');
  assert.deepEqual(result, limitBanner);
  assert.equal('link' in result, false);
});

test('AC2: holdBanner for null returns the usage-limit banner without a link key', T, () => {
  const result = holdBanner(null, '10:30:00 AM');
  assert.deepEqual(result, limitBanner);
  assert.equal('link' in result, false);
});

test('AC2: holdBanner for undefined returns the usage-limit banner without a link key', T, () => {
  const result = holdBanner(undefined, '10:30:00 AM');
  assert.deepEqual(result, limitBanner);
  assert.equal('link' in result, false);
});

test('AC3: Command.tsx imports from ../hold and calls holdBanner(state.quotaHoldKind, ...)', T, () => {
  assert.match(commandTsx, /from '\.\.\/hold(\.ts)?'/);
  assert.ok(commandTsx.includes('holdBanner(state.quotaHoldKind,'));
});

test('AC3: Command.tsx no longer hard-codes the usage-limit banner text', T, () => {
  assert.ok(!commandTsx.includes('Paused: driver usage limit'));
});

test('AC3: Command.tsx renders the banner link in a new tab with rel="noreferrer"', T, () => {
  assert.ok(commandTsx.includes('target="_blank"'));
  assert.ok(commandTsx.includes('rel="noreferrer"'));
});

test('AC3: Command.tsx still has a Resume queue button posting to /api/quota/release', T, () => {
  assert.match(commandTsx, /post\('\/api\/quota\/release'\)/);
  assert.match(commandTsx, />\s*Resume queue\s*</);
});
