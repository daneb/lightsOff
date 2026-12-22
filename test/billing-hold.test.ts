import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FALLBACK_HOLD_MS, RESET_SLACK_MS, usageLimit } from '../src/agents/quota.ts';

const NOW = new Date('2026-12-13T21:44:00Z'); // 23:44 in Johannesburg (UTC+2)
const BILLING_STRAIGHT =
  "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead";
const BILLING_CURLY =
  'Claude Code can’t use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead';
const BILLING_HOLD = { resetAt: new Date(NOW.getTime() + FALLBACK_HOLD_MS).toISOString(), stated: null, kind: 'billing' };

test('billing message with a straight apostrophe is a 30-minute billing hold', { timeout: 10_000 }, () => {
  assert.deepEqual(usageLimit(BILLING_STRAIGHT, NOW), BILLING_HOLD);
});

test('billing message with a curly apostrophe is a 30-minute billing hold', { timeout: 10_000 }, () => {
  assert.deepEqual(usageLimit(BILLING_CURLY, NOW), BILLING_HOLD);
});

test('billing message wrapped in a stage error (straight apostrophe) is a 30-minute billing hold', { timeout: 10_000 }, () => {
  assert.deepEqual(usageLimit(`slice S1: test stage failed (${BILLING_STRAIGHT})`, NOW), BILLING_HOLD);
});

test('billing message wrapped in a stage error (curly apostrophe) is a 30-minute billing hold', { timeout: 10_000 }, () => {
  assert.deepEqual(usageLimit(`slice S1: test stage failed (${BILLING_CURLY})`, NOW), BILLING_HOLD);
});

test('the billing hold length is the 30-minute usage-limit fallback', { timeout: 10_000 }, () => {
  assert.equal(FALLBACK_HOLD_MS, 30 * 60_000);
});

test('a usage-limit message with a stated reset is unchanged and has no kind', { timeout: 10_000 }, () => {
  const result = usageLimit("You've hit your usage limit · resets 3am (Africa/Johannesburg)", NOW);
  assert.deepEqual(result, {
    resetAt: new Date(Date.parse('2026-12-14T01:00:00Z') + RESET_SLACK_MS).toISOString(),
    stated: '3am (Africa/Johannesburg)',
  });
  assert.equal('kind' in result!, false);
});

test('a usage-limit message without a reset waits the fallback and has no kind', { timeout: 10_000 }, () => {
  const result = usageLimit('usage limit reached', NOW);
  assert.deepEqual(result, { resetAt: new Date(NOW.getTime() + FALLBACK_HOLD_MS).toISOString(), stated: null });
  assert.equal('kind' in result!, false);
});

test('"test the subscription form" is not a hold', { timeout: 10_000 }, () => {
  assert.equal(usageLimit('test the subscription form', NOW), null);
});

test('"payment service returned 500" is not a hold', { timeout: 10_000 }, () => {
  assert.equal(usageLimit('payment service returned 500', NOW), null);
});

test('"can\'t use your config" is not a hold', { timeout: 10_000 }, () => {
  assert.equal(usageLimit("can't use your config", NOW), null);
});
