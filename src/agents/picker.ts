// The picker's pure decisions: whether it is on for a repo, which issue it may start next, and whether an issue is
// refused. No I/O and no clock; the caller gathers the facts.
import type { FactoryConfig } from '../core/config.ts';
import type { IssueLink } from '../safety/merge-policy.ts';
import type { BacklogItem } from './backlog.ts';

export type PickerLimits = Pick<FactoryConfig['picker'], 'label' | 'maxUsdPerDay' | 'maxWaiting' | 'maxFailuresInARow'>;

export interface PickerFacts {
  readOnly: boolean;       // the factory is read-only
  held: boolean;           // dispatch is paused for a usage limit, billing or a sign-in
  busy: boolean;           // an issue the picker started is still in progress
  spentUsd: number;        // spent in the last 24 hours
  waiting: number;         // pull requests and questions waiting for a person
  failuresInARow: number;  // failed issues in a row, the latest included
  taken: number[];         // issue numbers that already have a work item
}

export type PickResult = { issue: number } | { wait: string };

/** Labels the factory adds itself; a person's "may start" label must not be one of them. */
const FACTORY_LABELS = ['factory', 'follow-up'];
const FACTORY_LABEL_PREFIXES = ['type:', 'priority:', 'size:'];
const COLLABORATORS = ['OWNER', 'MEMBER', 'COLLABORATOR'];

export function pickerOn(config: Pick<FactoryConfig, 'picker'>, repoId: string): boolean {
  const repos = config.picker.repos;
  return Object.hasOwn(repos, repoId) && repos[repoId] === true;
}

function validLabel(label: unknown): boolean {
  if (typeof label !== 'string' || label.trim() === '') return false;
  const lower = label.toLowerCase();
  return !FACTORY_LABELS.includes(lower) && !FACTORY_LABEL_PREFIXES.some((p) => lower.startsWith(p));
}

const positiveInteger = (n: unknown): boolean => Number.isInteger(n) && (n as number) >= 1;

/** The first invalid limit, in the order label, maxUsdPerDay, maxWaiting, maxFailuresInARow. */
function invalidLimit(limits: PickerLimits): keyof PickerLimits | undefined {
  if (!validLabel(limits.label)) return 'label';
  const usd: unknown = limits.maxUsdPerDay;
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd <= 0) return 'maxUsdPerDay';
  if (!positiveInteger(limits.maxWaiting)) return 'maxWaiting';
  if (!positiveInteger(limits.maxFailuresInARow)) return 'maxFailuresInARow';
  return undefined;
}

/** A non-finite count or amount counts as over its limit. */
const atLimit = (value: number, limit: number): boolean => !Number.isFinite(value) || value >= limit;

export function pickIssue(items: BacklogItem[], limits: PickerLimits, facts: PickerFacts): PickResult {
  const field = invalidLimit(limits);
  if (field) return { wait: `the picker setting ${field} is not valid` };
  if (facts.readOnly) return { wait: 'the factory is read-only' };
  if (atLimit(facts.failuresInARow, limits.maxFailuresInARow)) return { wait: `failed issues in a row: ${facts.failuresInARow}` };
  if (facts.held) return { wait: 'starting work is paused for a usage limit, billing or a sign-in' };
  if (facts.busy) return { wait: 'a picked issue is still in progress' };
  if (atLimit(facts.waiting, limits.maxWaiting)) return { wait: `waiting for a person: ${facts.waiting}` };
  if (atLimit(facts.spentUsd, limits.maxUsdPerDay)) {
    return { wait: `spent $${facts.spentUsd.toFixed(2)} of $${limits.maxUsdPerDay.toFixed(2)} in the last 24 hours` };
  }
  const label = limits.label.toLowerCase();
  const next = items.find((i) => i.labels.some((l) => l.toLowerCase() === label) && !facts.taken.includes(i.number));
  return next ? { issue: next.number } : { wait: `no open issue is labelled "${limits.label}"` };
}

export function issueRefusal(issue: IssueLink): string | undefined {
  if (!COLLABORATORS.includes(issue.authorAssociation.toUpperCase())) return "the issue's author is not a repo collaborator";
  if (issue.injection.length > 0) return 'the issue text contains prompt-injection markers';
  return undefined;
}
