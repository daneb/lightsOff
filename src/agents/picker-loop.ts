// One look of the issue picker: check the gates, continue cut-off work, or start at most one labelled issue.
// Never throws; only one look runs at a time; each look leaves at most one event in the ledger stream `factory`.
import { DEFAULT_CONFIG, type FactoryConfig } from '../core/config.ts';
import { githubRepo } from '../safety/merge-policy.ts';
import { listBacklog, type BacklogItem } from './backlog.ts';
import { IssueError, readIssue, type Gh } from './issues.ts';
import type { Factory } from './orchestrator.ts';
import { issueRefusal, limitReached, pickerFacts, pickerOn, pickIssue, runToResume, type PickerFacts, type PickerState } from './picker.ts';

export type PickerFactory = Pick<Factory, 'readOnly' | 'quotaHold' | 'manifest' | 'submitWork' | 'resumeRun'> & {
  projector: { state: PickerState };
  deps: Pick<Factory['deps'], 'online'> & { ledger: Pick<Factory['deps']['ledger'], 'append' | 'stream'> };
};
export type PickerOutcome = { started: string; issue: number } | { continued: string } | { wait: string };

type Repo = { id: string; name: string };
type Read = Awaited<ReturnType<typeof readIssue>>;

const STREAM = 'factory';
const ACTOR = 'factory:picker';
const MAX_REFUSED = 10;
const MAX_ERROR = 300;
const OUTCOME_TYPES = ['picker.started', 'picker.continued', 'picker.waiting'];
const PAUSED = { wait: 'paused by a person' };

export const FIRST_LOOK_MS = 5_000;
export const MIN_POLL_MS = 60_000;
export const MAX_POLL_MS = 24 * 3_600_000;

/** Time between looks: pollMs kept within MIN_POLL_MS and MAX_POLL_MS, or the default when it isn't a finite number. */
export function pollEvery(pollMs: unknown): number {
  if (typeof pollMs !== 'number' || !Number.isFinite(pollMs)) return DEFAULT_CONFIG.picker.pollMs;
  return Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, pollMs));
}

export class Picker {
  readonly #factory: PickerFactory;
  readonly #config: Pick<FactoryConfig, 'picker'>;
  readonly #gh: Gh;
  readonly #now: () => number;
  #current?: Promise<PickerOutcome | undefined>;
  #timer?: NodeJS.Timeout;

  constructor(factory: PickerFactory, config: Pick<FactoryConfig, 'picker'>, opts: { gh: Gh; now?: () => number }) {
    this.#factory = factory;
    this.#config = config;
    this.#gh = opts.gh;
    this.#now = opts.now ?? Date.now;
  }

  look(): Promise<PickerOutcome | undefined> {
    return (this.#current ??= this.#run().finally(() => { this.#current = undefined; }));
  }

  /** Look FIRST_LOOK_MS from now, then every pollMs after each look ends. Replaces any earlier timer. */
  start(): void {
    this.stop();
    this.#schedule(FIRST_LOOK_MS);
  }

  /** No more looks; a look going on ends by itself and sets no next timer. */
  stop(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #schedule(ms: number): void {
    const timer = setTimeout(() => {
      this.look()
        .catch((err) => console.error('[lightsOff] the picker could not look for work:', err))
        .finally(() => { if (this.#timer === timer) this.#schedule(pollEvery(this.#config.picker.pollMs)); });
    }, ms);
    timer.unref();
    this.#timer = timer;
  }

  async #run(): Promise<PickerOutcome | undefined> {
    let outcome: PickerOutcome | undefined;
    try {
      outcome = await this.#decide();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      outcome = { wait: `could not look for work: ${message.slice(0, MAX_ERROR)}` };
    }
    this.#record(outcome);
    return outcome;
  }

  async #decide(): Promise<PickerOutcome | undefined> {
    const f = this.#factory;
    const all = f.manifest()?.repos ?? [];
    const repos: Repo[] = all.flatMap((r) => {
      const name = githubRepo(r.location);
      return name && pickerOn(this.#config, r.id) ? [{ id: r.id, name }] : [];
    });
    if (repos.length === 0) return undefined;
    if (f.readOnly) return { wait: 'the factory is read-only' };
    if (this.#paused()) return PAUSED;
    const online = await (async () => f.deps.online())().catch(() => true); // a check that can't run counts as online
    if (online === false) return { wait: 'there is no internet connection' };
    const limits = this.#config.picker;
    const state = this.#state(repos);
    const runId = runToResume(state);
    if (runId !== undefined) {
      const busy = Object.values(state.works).some((w) => w.picked === true && w.status === 'running');
      const why = limitReached(limits, { ...this.#facts(repos[0].id, repos, 0), busy, waiting: 0 });
      if (why) return { wait: why };
      return { continued: (await f.resumeRun(runId)).runId };
    }
    const openPrs = await this.#openPrs(repos);
    const waits: string[] = [];
    for (const repo of repos) {
      const facts = this.#facts(repo.id, repos, openPrs);
      const why = limitReached(limits, facts);
      if (why) return { wait: why };
      const items = await listBacklog(this.#gh, all, repo.id);
      const skip: number[] = [];
      for (let refused = 0; refused < MAX_REFUSED; refused++) {
        const pick = pickIssue(items, limits, { ...facts, taken: [...facts.taken, ...skip] });
        if ('wait' in pick) { waits.push(pick.wait); break; }
        const read = await this.#read(repo.name, pick.issue);
        if (typeof read !== 'string') return this.#start(repo, repos, openPrs, items, skip, pick.issue, read);
        waits.push(`issue #${pick.issue} of ${repo.id} was refused: ${read}`);
        skip.push(pick.issue);
      }
    }
    return { wait: [...new Set(waits)].join('; ') };
  }

  /** Decide again with fresh facts, then start; no `await` before submitWork so nothing can change in between. */
  #start(repo: Repo, repos: Repo[], openPrs: number, items: BacklogItem[], skip: number[], issue: number, read: Read): Promise<PickerOutcome> | PickerOutcome {
    if (this.#paused()) return PAUSED;
    const facts = this.#facts(repo.id, repos, openPrs);
    const again = pickIssue(items, this.#config.picker, { ...facts, taken: [...facts.taken, ...skip] });
    if ('wait' in again) return again;
    if (again.issue !== issue) return { wait: 'the work changed while the issue was read' };
    return this.#factory.submitWork({ title: read.title, request: read.request, repoId: repo.id, mode: 'request', issue: read.issue, picked: true })
      .then((started) => ({ started, issue }));
  }

  /** The issue as read, or why it is refused. Errors other than a 400 IssueError end the look. */
  async #read(name: string, issue: number): Promise<string | Read> {
    try {
      const read = await readIssue(this.#gh, name, String(issue));
      return issueRefusal(read.issue) ?? read;
    } catch (err) {
      if (err instanceof IssueError && err.status === 400) return err.message;
      throw err;
    }
  }

  async #openPrs(repos: Repo[]): Promise<number> {
    const prefix = this.#factory.manifest()?.permissions.branchPrefix ?? '';
    let count = 0;
    for (const repo of repos) {
      const res = await this.#gh(['pr', 'list', '--repo', repo.name, '--state', 'open', '--limit', '200', '--json', 'headRefName,isCrossRepository']);
      if (res.code !== 0) throw new Error(`gh failed: ${res.stderr.trim().slice(0, MAX_ERROR)}`);
      const prs = JSON.parse(res.stdout) as { headRefName: string; isCrossRepository: boolean }[];
      count += prs.filter((p) => !p.isCrossRepository && p.headRefName.startsWith(prefix)).length;
    }
    return count;
  }

  /** The state without failed picked works of repos the picker is off for: nobody continues them. */
  #state(repos: Repo[]): PickerState {
    const { works, runs } = this.#factory.projector.state;
    const ids = new Set(repos.map((r) => r.id));
    const kept = Object.entries(works).filter(([, w]) => !(w.picked === true && w.status === 'failed' && !ids.has(w.repoId ?? '')));
    return { works: Object.fromEntries(kept), runs };
  }

  #facts(repoId: string, repos: Repo[], openPrs: number): PickerFacts {
    const f = this.#factory;
    const resumedAt = f.deps.ledger.stream(STREAM).findLast((e) => e.type === 'picker.unpaused')?.ts;
    return pickerFacts(this.#state(repos), { repoId, now: this.#now(), readOnly: f.readOnly, held: f.quotaHold !== null, openPrs, resumedAt });
  }

  #paused(): boolean {
    const last = this.#factory.deps.ledger.stream(STREAM).findLast((e) => e.type === 'picker.paused' || e.type === 'picker.unpaused');
    return last?.type === 'picker.paused';
  }

  #record(outcome: PickerOutcome | undefined): void {
    if (outcome === undefined || this.#factory.readOnly) return;
    const { ledger } = this.#factory.deps;
    const type = 'started' in outcome ? 'picker.started' : 'continued' in outcome ? 'picker.continued' : 'picker.waiting';
    const last = ledger.stream(STREAM).findLast((e) => OUTCOME_TYPES.includes(e.type));
    const repeat = 'wait' in outcome && last?.type === 'picker.waiting' && last.payload.wait === outcome.wait;
    if (!repeat) ledger.append({ stream: STREAM, type, actor: ACTOR, payload: outcome });
  }
}
