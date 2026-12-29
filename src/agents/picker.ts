// The picker's pure decisions: whether it is on for a repo, which issue it may start next, and whether an issue is
// refused. No I/O and no clock; the caller gathers the facts.
import type { FactoryConfig } from '../core/config.ts';
import type { FactoryState, RunView, WorkView } from '../core/projections.ts';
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

/** Why nothing may start now, whatever the issues are; undefined when an issue may start. */
export function limitReached(limits: PickerLimits, facts: PickerFacts): string | undefined {
  const field = invalidLimit(limits);
  if (field) return `the picker setting ${field} is not valid`;
  if (facts.readOnly) return 'the factory is read-only';
  if (atLimit(facts.failuresInARow, limits.maxFailuresInARow)) return `failed issues in a row: ${facts.failuresInARow}`;
  if (facts.held) return 'starting work is paused for a usage limit, billing or a sign-in';
  if (facts.busy) return 'a picked issue is still in progress';
  if (atLimit(facts.waiting, limits.maxWaiting)) return `waiting for a person: ${facts.waiting}`;
  if (atLimit(facts.spentUsd, limits.maxUsdPerDay)) {
    return `spent $${facts.spentUsd.toFixed(2)} of $${limits.maxUsdPerDay.toFixed(2)} in the last 24 hours`;
  }
  return undefined;
}

export function pickIssue(items: BacklogItem[], limits: PickerLimits, facts: PickerFacts): PickResult {
  const why = limitReached(limits, facts);
  if (why) return { wait: why };
  const label = limits.label.toLowerCase();
  const next = items.find((i) => i.labels.some((l) => l.toLowerCase() === label) && !facts.taken.includes(i.number));
  return next ? { issue: next.number } : { wait: `no open issue is labelled "${limits.label}"` };
}

export const RESTART_REASON = 'factory restarted during run';
export const MAX_RESTARTS = 3;
export type PickerState = Pick<FactoryState, 'works' | 'runs'>;

const BUSY_STATUSES = ['scoping', 'queued', 'running', 'waiting-quota', 'splitting', 'blocked'];
const WAITING_STATUSES = ['needs-info', 'spec-review', 'awaiting-approval', 'split-proposed'];
const DAY_MS = 24 * 3_600_000;

const lastRun = (state: PickerState, w: WorkView): RunView | undefined => {
  const id = w.runIds.at(-1);
  return id === undefined ? undefined : state.runs[id];
};

/** A failed work whose last run a restart cut off, with fewer than MAX_RESTARTS restarts so far. */
function resumable(state: PickerState, w: WorkView): boolean {
  const last = lastRun(state, w);
  if (w.status !== 'failed' || last?.abandonReason !== RESTART_REASON || last.supersededBy) return false;
  const restarts = w.runIds.filter((id) => state.runs[id]?.abandonReason === RESTART_REASON).length;
  return restarts < MAX_RESTARTS;
}

const pickedWorks = (state: PickerState): WorkView[] => Object.values(state.works).filter((w) => w.picked === true);

/** The run to resume: a picked work's run that a restart cut off. */
export function runToResume(state: PickerState): string | undefined {
  const oldest = pickedWorks(state)
    .filter((w) => resumable(state, w))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
  return oldest?.runIds.at(-1);
}

/** A run counts when it is still going, its times can't be read, or it started or ended in the 24 hours before now. */
function inLastDay(run: RunView, now: number): boolean {
  if (run.endedAt === undefined) return true;
  const start = Date.parse(run.startedAt);
  const end = Date.parse(run.endedAt);
  if (Number.isNaN(start) || Number.isNaN(end)) return true;
  return Math.max(start, end) >= now - DAY_MS;
}

function failuresInARow(state: PickerState, resumedAt: string | undefined): number {
  const since = resumedAt === undefined ? -Infinity : Date.parse(resumedAt);
  const newestFirst = pickedWorks(state).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  let count = 0;
  for (const w of newestFirst) {
    if (w.status === 'done') break;
    if (w.status !== 'failed' && w.status !== 'halted') continue;
    if (resumable(state, w) || lastRun(state, w)?.status === 'cancelled') continue;
    if (Date.parse(w.createdAt) <= since) continue;
    count++;
  }
  return count;
}

export function pickerFacts(state: PickerState, o: {
  repoId: string;
  now: number;
  readOnly: boolean;
  held: boolean;
  openPrs: number;
  resumedAt?: string;
}): PickerFacts {
  const picked = pickedWorks(state);
  const taken = new Set<number>();
  for (const w of Object.values(state.works)) if (w.repoId === o.repoId && w.issue) taken.add(w.issue.number);
  return {
    readOnly: o.readOnly,
    held: o.held,
    busy: picked.some((w) => BUSY_STATUSES.includes(w.status) || resumable(state, w)),
    spentUsd: Object.values(state.runs).filter((r) => inLastDay(r, o.now)).reduce((sum, r) => sum + r.costUsd, 0),
    waiting: o.openPrs + picked.filter((w) => WAITING_STATUSES.includes(w.status)).length,
    failuresInARow: failuresInARow(state, o.resumedAt),
    taken: [...taken],
  };
}

const FINISHED_STATUSES = ['done', 'failed', 'halted', 'cancelled', 'interrupted', 'rejected', 'split'];

/** The id of unfinished work for an issue, so that the issue isn't started twice. */
export function unfinishedWork(works: PickerState['works'], repoId: string, issue: number): string | undefined {
  return Object.values(works).find((w) => w.repoId === repoId && w.issue?.number === issue && !FINISHED_STATUSES.includes(w.status))?.id;
}

export function issueRefusal(issue: IssueLink): string | undefined {
  if (!COLLABORATORS.includes(issue.authorAssociation.toUpperCase())) return "the issue's author is not a repo collaborator";
  if (issue.injection.length > 0) return 'the issue text contains prompt-injection markers';
  return undefined;
}
