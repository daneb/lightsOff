import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FALLBACK_HOLD_MS, RESET_SLACK_MS, nextLocalTime, usageLimit } from '../src/agents/quota.ts';

test('the Claude Code limit message (seen live) resets at the next stated local time', () => {
  const now = new Date('2026-12-13T21:44:00Z'); // 23:44 in Johannesburg (UTC+2)
  const u = usageLimit("You've hit your 5-hour limit · resets 3am (Africa/Johannesburg)", now)!;
  assert.equal(u.resetAt, new Date(Date.parse('2026-12-14T01:00:00Z') + RESET_SLACK_MS).toISOString());
  assert.equal(u.stated, '3am (Africa/Johannesburg)');
});

test('a limit without a readable reset waits the fallback; ordinary errors and transient rate limits are not limits', () => {
  const now = new Date('2026-12-13T21:44:00Z');
  assert.equal(usageLimit('Claude usage limit reached.', now)!.resetAt, new Date(now.getTime() + FALLBACK_HOLD_MS).toISOString());
  assert.equal(usageLimit('spec stage failed: schema validation', now), null);
  assert.equal(usageLimit('429 rate limit, retry in 2s', now), null);
});

test('next local time handles 12am/12pm, minutes, and unknown time zones', () => {
  const now = new Date('2026-12-13T10:30:00Z');
  assert.equal(nextLocalTime(now, 12, 0, 'pm', 'UTC')!.toISOString(), '2026-12-13T12:00:00.000Z');
  assert.equal(nextLocalTime(now, 12, 0, 'am', 'UTC')!.toISOString(), '2026-12-14T00:00:00.000Z');
  assert.equal(nextLocalTime(now, 10, 15, undefined, 'UTC')!.toISOString(), '2026-12-14T10:15:00.000Z');
  assert.equal(nextLocalTime(now, 3, 0, 'am', 'Not/AZone'), null);
});
