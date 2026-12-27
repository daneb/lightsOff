// Driver usage limits (subscription quotas). A run that hits one isn't a defect in the work: the factory holds the
// queue until the limit resets and then runs the work again, instead of failing every queued item in turn.

const LIMIT = /\b(hit your [\w -]*limit|usage limit (reached|exceeded)|quota (exceeded|exhausted)|out of (credits|quota))\b/i;
const RESETS = /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)*)\))?/i;
/** A Claude subscription that can't be used (e.g. payment past due): held like a limit with no stated reset. */
const BILLING = /can['’]t use your Claude subscription/i;
/** An expired Claude OAuth sign-in: held like a limit with no stated reset, until someone signs in again. */
const SIGN_IN = /OAuth (?:access )?token has expired/i;

/** Wait this long when a limit is hit but its reset time can't be read. */
export const FALLBACK_HOLD_MS = 30 * 60_000;
/** Start again a little after the stated reset, so the provider's clock has turned over too. */
export const RESET_SLACK_MS = 2 * 60_000;
/** The longest delay setTimeout honours (2^31 - 1 ms); longer delays fire after 1 ms. */
export const MAX_TIMER_MS = 2_147_483_647;

export interface UsageLimit {
  resetAt: string;
  /** The reset as the provider stated it, e.g. "3am (Africa/Johannesburg)". */
  stated: string | null;
  /** Set only for a Claude subscription billing failure or an expired sign-in; absent for a usage limit. */
  kind?: 'billing' | 'sign-in' | 'offline';
}

/** How long an offline hold lasts before the factory checks the connection again. */
export const OFFLINE_HOLD_MS = 5 * 60_000;

/** The hold for a run that failed while the machine had no internet connection. */
export function offlineLimit(now = new Date()): UsageLimit {
  return { resetAt: new Date(now.getTime() + OFFLINE_HOLD_MS).toISOString(), stated: null, kind: 'offline' };
}

/** Is this driver error a usage limit (or a billing failure, or an expired sign-in)? If so, when may the factory try again? */
export function usageLimit(message: string, now = new Date()): UsageLimit | null {
  if (!LIMIT.test(message)) {
    const kind = BILLING.test(message) ? 'billing' : SIGN_IN.test(message) ? 'sign-in' : null;
    if (!kind) return null;
    return { resetAt: new Date(now.getTime() + FALLBACK_HOLD_MS).toISOString(), stated: null, kind };
  }
  const m = message.match(RESETS);
  const at = m ? nextLocalTime(now, Number(m[1]), Number(m[2] ?? 0), m[3]?.toLowerCase() as 'am' | 'pm' | undefined, m[4]) : null;
  const resetAt = at ? new Date(at.getTime() + RESET_SLACK_MS) : new Date(now.getTime() + FALLBACK_HOLD_MS);
  return { resetAt: resetAt.toISOString(), stated: m ? m[0].replace(/^resets?\s+(at\s+)?/i, '') : null };
}

/** The next instant after `now` whose wall-clock time in `timeZone` (default: this machine's) is hour:minute. */
export function nextLocalTime(now: Date, hour: number, minute: number, meridiem?: 'am' | 'pm', timeZone?: string): Date | null {
  let h = hour;
  if (meridiem === 'pm' && h < 12) h += 12;
  if (meridiem === 'am' && h === 12) h = 0;
  if (h > 23 || minute > 59) return null;
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  } catch {
    return null; // unknown time zone
  }
  const start = Math.ceil(now.getTime() / 60_000) * 60_000;
  for (let t = start; t <= start + 48 * 3_600_000; t += 60_000) {
    const parts = fmt.formatToParts(new Date(t));
    const hh = Number(parts.find((p) => p.type === 'hour')?.value);
    const mm = Number(parts.find((p) => p.type === 'minute')?.value);
    if (hh === h && mm === minute) return new Date(t);
  }
  return null;
}
