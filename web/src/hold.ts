export type HoldKind = 'billing' | 'sign-in' | 'offline' | 'limit' | null;

export interface HoldBanner { title: string; text: string; link?: { label: string; href: string } }

/** What the Command page says while the queue is held. `time` is when queued work starts again, already formatted. */
export function holdBanner(kind: HoldKind | undefined, time: string): HoldBanner {
  if (kind === 'billing') {
    return {
      title: "Paused: Claude subscription can't be used.",
      text: `Usually a payment is past due. The factory tries again at ${time}.`,
      link: { label: 'Check billing', href: 'https://claude.ai/settings/billing' },
    };
  }
  if (kind === 'sign-in') {
    return {
      title: 'Paused: the Claude sign-in has expired.',
      text: `Run "claude auth login" in a terminal, then resume the queue. The factory tries again at ${time}.`,
    };
  }
  if (kind === 'offline') {
    return { title: 'Paused: no internet connection.', text: `The factory checks again at ${time} and carries on by itself.` };
  }
  return { title: 'Paused: driver usage limit.', text: `Queued work starts again at ${time}.` };
}
