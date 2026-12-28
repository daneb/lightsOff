const TITLES: Record<string, string> = {
  billing: "Interrupted: the Claude subscription can't be used.",
  'sign-in': 'Interrupted: the Claude sign-in has expired.',
  offline: 'Interrupted: the internet connection was lost.',
};

/** Banner title for what stopped a run, or undefined when the kind has no specific title. */
export function stopTitle(kind: string | undefined): string | undefined {
  return kind !== undefined && Object.hasOwn(TITLES, kind) ? TITLES[kind] : undefined;
}

/** Local reset time, or undefined when `resetAt` is missing or not a valid date. */
function resetTime(resetAt: string | undefined): string | undefined {
  if (!resetAt) return undefined;
  const date = new Date(resetAt);
  return Number.isNaN(date.getTime()) ? undefined : date.toLocaleString();
}

/** Banner text after the title; empty when it needs a reset time that is unknown. */
export function stopText(kind: string | undefined, stated: string | null | undefined, resetAt: string | undefined): string {
  if (stopTitle(kind) !== undefined) {
    const time = resetTime(resetAt);
    return time ? `The queue was held until ${time}.` : '';
  }
  if (stated != null) return `Resets ${stated}.`;
  const time = resetTime(resetAt);
  return time ? `Resets ${time}.` : '';
}
