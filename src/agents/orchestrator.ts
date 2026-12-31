import { assessRun, type Assessment } from '../core/assessment.ts';
import { Projector, type RunView } from '../core/projections.ts';
import type { EnvironmentManifest } from '../contracts/schemas.ts';
import type { LedgerEvent } from '../core/ledger.ts';
import * as analyst from './analyst.ts';
import type { FactoryDeps } from './deps.ts';
import { recordPolicies } from './policy-record.ts';
import { draftSpec, resumeFrom, runStream, startRun, type ResumeFrom, type RunHandle } from './pipeline.ts';
import { MAX_TIMER_MS, OFFLINE_HOLD_MS } from './quota.ts';
import { proposeSplit } from './splitter.ts';
import * as supervisor from './supervisor.ts';
import type { IssueLink } from '../safety/merge-policy.ts';
import { RESTART_REASON } from './picker.ts';

const MAX_CANCEL_REASON = 500;
const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

type HoldKind = 'billing' | 'sign-in' | 'offline' | 'limit';
/** A usage limit marked `kind: 'billing'`, `'sign-in'` or `'offline'` keeps that kind; any other is a plain usage limit. */
const holdKind = (usageLimit: { kind?: string } | null | undefined): HoldKind =>
  usageLimit?.kind === 'billing' || usageLimit?.kind === 'sign-in' || usageLimit?.kind === 'offline' ? usageLimit.kind : 'limit';

type SplitItem = { key: string; title: string; request: string; dependsOn: string[] };

/** Items ordered so each comes after its dependencies; undefined when a key is unknown or the graph has a cycle. */
function topoOrder(items: SplitItem[]): SplitItem[] | undefined {
  const byKey = new Map(items.map((i) => [i.key, i]));
  const out: SplitItem[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (i: SplitItem): boolean => {
    if (state.get(i.key) === 'done') return true;
    if (state.get(i.key) === 'visiting') return false;
    state.set(i.key, 'visiting');
    for (const k of i.dependsOn) { const d = byKey.get(k); if (!d || !visit(d)) return false; }
    state.set(i.key, 'done');
    out.push(i);
    return true;
  };
  return items.every(visit) ? out : undefined;
}

/**
 * The factory facade used by the API: setup, intake, dispatch queue and human approvals.
 * All state lives in the ledger; this class only holds in-flight promises.
 */
export class Factory {
  readonly deps: FactoryDeps;
  readonly projector = new Projector();
  readonly #pendingPr = new Map<string, (ok: boolean) => void>();
  readonly #intake = new Set<Promise<unknown>>();
  readonly #runs = new Map<string, RunHandle>();
  readonly #pendingDesign = new Map<string, (ok: boolean) => void>();
  readonly #queue: string[] = [];
  /** workId → its split in progress. */
  readonly #splits = new Map<string, Promise<void>>();
  #active = 0;
  /** Work ids with a run from #launch until that run has ended; the ledger projection catches up too late. */
  readonly #launched = new Set<string>();
  /** Work whose spec the Spec Writer is drafting, from the start of draftSpec until it has ended or failed. */
  readonly #drafting = new Set<string>();
  /** workId → a unique token of its newest assessment still under way; only the newest may start or split the work. */
  readonly #assessments = new Map<string, symbol>();
  readonly maxParallelRuns: number;
  /** While a driver usage limit holds, nothing is dispatched; work waits in the queue. */
  #heldUntil = 0;
  /** Whether the hold in force is a billing stop, an expired sign-in or a usage limit; only meaningful while #heldUntil is in force. */
  #heldKind: HoldKind = 'limit';
  /** Bumped whenever a hold is installed or released, so a connection check that answers late changes nothing. */
  #holdGen = 0;
  /** workId → the run a usage limit interrupted, to resume from when the work is dispatched again. */
  readonly #resumeFor = new Map<string, string>();
  #holdTimer: ReturnType<typeof setTimeout> | undefined;
  readOnly = false;

  readonly #assess: (run: RunView) => Assessment;

  constructor(deps: FactoryDeps, opts: { maxParallelRuns?: number; assess?: (run: RunView) => Assessment } = {}) {
    this.deps = deps;
    this.maxParallelRuns = opts.maxParallelRuns ?? 2;
    this.#assess = opts.assess ?? assessRun;
  }

  boot(): { chainOk: boolean } {
    const { ledger } = this.deps;
    const chain = ledger.verifyChain();
    // `all` returns one page at a time; keep reading until the ledger is exhausted.
    for (let page = ledger.all(); page.length > 0; page = ledger.all(page.at(-1)!.seq)) this.projector.applyAll(page);
    ledger.subscribe((e) => this.projector.apply(e));
    if (!chain.ok) {
      this.readOnly = true;
      ledger.append({ stream: 'factory', type: 'tripwire.tripped', actor: 'factory:tripwire', payload: { id: 'ledger-integrity', severity: 'critical', message: `Ledger chain broken at ${chain.brokenAt}: ${chain.reason}` } });
      return { chainOk: false };
    }
    recordPolicies(ledger, this.deps.blobs, this.deps.policies);
    const m = this.manifest();
    if (m) this.deps.drivers.manifestDriver = m.driver.name;
    // Runs that were in flight when the factory stopped can't be resumed safely.
    for (const run of Object.values(this.projector.state.runs)) {
      if (run.status === 'running' || run.status === 'awaiting-approval') {
        ledger.append({ stream: runStream(run.id), type: 'run.abandoned', actor: 'factory', payload: { reason: RESTART_REASON } });
        ledger.append({ stream: `work:${run.workId}`, type: 'work.finished', actor: 'factory', payload: { status: 'failed', runId: run.id } });
      }
    }
    ledger.subscribe((e) => this.#onWorkEnded(e));
    this.#recoverSplits();
    this.#closeOrphanedHold();
    this.#recoverHeld();
    this.#recoverQueued();
    this.#recoverPicked();
    ledger.append({ stream: 'factory', type: 'factory.booted', actor: 'factory', payload: { chainEvents: chain.count, head: chain.head } });
    return { chainOk: true };
  }

  /** Assess blocked works whose dependencies are all done, and retry splits interrupted by a stop. */
  #recoverSplits() {
    for (const w of Object.values(this.projector.state.works)) {
      if (w.status === 'blocked' && this.#dependenciesDone(w.dependsOn ?? [])) this.#background(this.#assessAndMaybeDispatch(w.id));
      else if (w.status === 'splitting') this.#startSplit(w.id);
    }
  }

  /** A hold recorded before the stop whose reset has passed is closed, so the ledger shows dispatch resumed. */
  #closeOrphanedHold() {
    const events = this.deps.ledger.stream('factory').filter((e) => e.type === 'factory.quota.held' || e.type === 'factory.quota.released');
    const last = events.at(-1);
    if (last?.type !== 'factory.quota.held' || Date.parse((last.payload as { until: string }).until) > Date.now()) return;
    this.deps.ledger.append({ stream: 'factory', type: 'factory.quota.released', actor: 'factory', payload: { queued: [] } });
  }

  /** The usage-limit failure of a run that hasn't been resumed yet, with its ledger seq. */
  #usageLimitFailure(runId: string): { seq: number; resetAt: string; kind: HoldKind } | undefined {
    const events = this.deps.ledger.stream(runStream(runId));
    if (events.some((e) => e.type === 'run.superseded')) return undefined;
    const failed = events.findLast((e) => e.type === 'run.failed');
    const usageLimit = (failed?.payload as { usageLimit?: { resetAt?: string; kind?: string } | null } | undefined)?.usageLimit;
    const resetAt = usageLimit?.resetAt;
    return failed && resetAt ? { seq: failed.seq, resetAt, kind: holdKind(usageLimit) } : undefined;
  }

  /** Requeue work held for a usage limit before the stop, in interruption order, under one hold until the latest reset. */
  #recoverHeld() {
    const recovered: { workId: string; runId: string; seq: number; resetAt: string; kind: HoldKind }[] = [];
    for (const w of Object.values(this.projector.state.works)) {
      if (w.status !== 'waiting-quota') continue;
      const runId = w.runIds.at(-1);
      const failure = runId ? this.#usageLimitFailure(runId) : undefined;
      if (runId && failure) recovered.push({ workId: w.id, runId, ...failure });
      else this.#say(w.id, `"${w.title}" (${w.id}) can't be resumed automatically: ${runId ? `its last run ${runId} did not stop for a usage limit, or was already resumed` : 'it has no run to resume from'}.`);
    }
    if (!recovered.length) return;
    recovered.sort((a, b) => a.seq - b.seq);
    for (const r of recovered) {
      this.#queue.push(r.workId);
      this.#resumeFor.set(r.workId, r.runId);
    }
    const latest = recovered.reduce((a, b) => (Date.parse(b.resetAt) > Date.parse(a.resetAt) ? b : a));
    if (Date.parse(latest.resetAt) > Date.now()) this.#holdUntil(latest.workId, latest.runId, latest.resetAt, latest.kind);
    this.#pump();
  }

  /** Requeue work that was queued but never started before the stop, in queued order, after the held work. */
  #recoverQueued() {
    if (!this.manifest()) return; // Without an environment nothing can start; the work stays queued for a later boot.
    const queuedAt = (workId: string) => this.deps.ledger.stream(supervisor.workStream(workId))
      .findLast((e) => e.type === 'work.plan.proposed' || e.type === 'work.plan.approved')?.seq ?? 0;
    Object.values(this.projector.state.works)
      .filter((w) => w.status === 'queued')
      .map((w) => ({ workId: w.id, seq: queuedAt(w.id) }))
      .sort((a, b) => a.seq - b.seq)
      .forEach(({ workId }) => this.#enqueue(workId));
  }

  /** Assess and run picked work whose assessment was cut off by a stop; work a person submitted stays as it is. */
  #recoverPicked() {
    if (!this.manifest()) return;
    for (const w of Object.values(this.projector.state.works)) {
      if (w.picked === true && w.status === 'scoping') this.#background(this.#assessAndMaybeDispatch(w.id));
    }
  }

  #dependenciesDone(dependsOn: string[]): boolean {
    return dependsOn.every((id) => this.projector.state.works[id]?.status === 'done');
  }

  /** When a work ends, unblock dependents whose dependencies are all done, or tell them a dependency didn't succeed. */
  #onWorkEnded(e: LedgerEvent) {
    if (e.type !== 'work.finished' && e.type !== 'work.rejected') return;
    const ended = this.projector.state.works[e.stream.slice('work:'.length)];
    if (!ended) return;
    for (const w of Object.values(this.projector.state.works)) {
      if (w.status !== 'blocked' || !w.dependsOn?.includes(ended.id)) continue;
      if (ended.status === 'done') {
        if (this.#dependenciesDone(w.dependsOn)) this.#background(this.#assessAndMaybeDispatch(w.id));
      } else if (['failed', 'halted', 'rejected'].includes(ended.status)) {
        this.#say(w.id, `Still blocked: the work item it builds on, "${ended.title}" (${ended.id}), ended ${ended.status}.`);
      }
    }
  }

  #say(workId: string, text: string) {
    this.deps.ledger.append({ stream: supervisor.workStream(workId), type: 'work.message', actor: 'agent:supervisor', payload: { from: 'supervisor', text } });
  }

  #splitProposed(workId: string): supervisor.WorkState & { split: NonNullable<supervisor.WorkState['split']> } {
    const w = supervisor.loadWork(this.deps, workId);
    if (!w) throw httpError(404, `unknown work ${workId}`);
    if (w.status !== 'split-proposed' || !w.split) throw httpError(409, `work ${workId} has no split proposal awaiting approval (status: ${w.status})`);
    return w as supervisor.WorkState & { split: NonNullable<supervisor.WorkState['split']> };
  }

  /** Create one child work per proposed item, in dependency order; children with dependencies wait blocked. */
  approveSplit(workId: string): { ok: true; children: { key: string; workId: string }[] } {
    this.#guard();
    const parent = this.#splitProposed(workId);
    const ordered = topoOrder(parent.split.items);
    if (!ordered) throw httpError(409, `work ${workId} has a split with unknown or circular dependency keys`);
    const ids = new Map<string, string>();
    for (const item of ordered) {
      const dependsOn = item.dependsOn.map((k) => ids.get(k)!);
      ids.set(item.key, supervisor.createWork(this.deps, { title: item.title, request: item.request, repoId: parent.repoId ?? undefined, mode: 'request', grants: parent.grants, parentId: workId, dependsOn, kind: parent.kind }));
    }
    const children = parent.split.items.map((i) => ({ key: i.key, workId: ids.get(i.key)! }));
    this.deps.ledger.append({ stream: supervisor.workStream(workId), type: 'work.split.approved', actor: 'user', payload: { children } });
    for (const item of ordered) {
      const on = item.dependsOn.map((k) => ids.get(k)!);
      if (on.length) this.deps.ledger.append({ stream: supervisor.workStream(ids.get(item.key)!), type: 'work.blocked', actor: 'agent:supervisor', payload: { on } });
      else this.#background(this.#assessAndMaybeDispatch(ids.get(item.key)!));
    }
    return { ok: true, children };
  }

  declineSplit(workId: string): { ok: true } {
    this.#guard();
    this.#splitProposed(workId);
    this.deps.ledger.append({ stream: supervisor.workStream(workId), type: 'work.rejected', actor: 'user', payload: { reason: 'split declined' } });
    this.#say(workId, 'Split declined: this work item is rejected and no child work items were created.');
    return { ok: true };
  }

  #guard() {
    if (this.readOnly) throw new Error('factory is in read-only mode: ledger integrity failure');
  }

  manifest(): EnvironmentManifest | undefined {
    return analyst.verifiedManifest(this.deps);
  }

  // ── Setup (Analyst) ──
  startSetup() { this.#guard(); analyst.startSetup(this.deps); }
  async setupAnswer(text: string) { this.#guard(); await analyst.answer(this.deps, text); }
  editDraft(draft: unknown) { this.#guard(); analyst.editDraft(this.deps, draft); }
  addRepo(input: { location: string; testCommand?: string }) { this.#guard(); return analyst.addRepo(this.deps, input); }
  removeRepo(id: string) { this.#guard(); return analyst.removeRepo(this.deps, id); }
  async verify() { this.#guard(); return analyst.verify(this.deps); }

  // ── Intake (Supervisor) ──
  async submitWork(input: { title: string; request: string; repoId?: string; mode: 'spec' | 'request'; grants?: string[]; issue?: IssueLink; picked?: boolean; kind?: supervisor.WorkKind }): Promise<string> {
    this.#guard();
    const id = supervisor.createWork(this.deps, input);
    if (input.mode === 'spec') this.#background(this.draftSpec(id));
    else this.#background(this.#assessAndMaybeDispatch(id));
    return id;
  }

  async reply(workId: string, text: string) {
    this.#guard();
    this.#refuseWhileSplitting(workId);
    if (this.#launched.has(workId)) throw httpError(409, `work ${workId} has an active run; reply once it has ended`);
    const inSpecReview = this.projector.state.works[workId]?.status === 'spec-review';
    if (inSpecReview) this.#refuseWhileDrafting(workId);
    this.#dequeue(workId);
    if (inSpecReview) {
      supervisor.amendRequest(this.deps, workId, text);
      return this.draftSpec(workId);
    }
    if (/\b(draft|write) (the |a )?spec\b/i.test(text)) {
      this.deps.ledger.append({ stream: supervisor.workStream(workId), type: 'work.message', actor: 'user', payload: { from: 'user', text } });
      return this.draftSpec(workId);
    }
    await this.#assessThenMaybeDispatch(workId, () => supervisor.reply(this.deps, workId, text, this.manifest()));
  }

  async draftSpec(workId: string) {
    this.#guard();
    this.#refuseWhileSplitting(workId);
    const m = this.manifest();
    if (!m) return supervisor.assess(this.deps, workId, undefined);
    this.#drafting.add(workId);
    try {
      this.deps.ledger.append({ stream: supervisor.workStream(workId), type: 'work.message', actor: 'agent:supervisor', payload: { from: 'supervisor', text: 'Asking the **Spec Writer** to draft a specification (read-only access to the repo)…' } });
      await draftSpec(this.deps, workId, m);
    } finally {
      this.#drafting.delete(workId);
    }
  }

  #refuseWhileDrafting(workId: string) {
    if (this.#drafting.has(workId)) throw httpError(409, `work ${workId}: the Spec Writer is still drafting; reply or accept once the draft shows`);
  }

  async acceptSpec(workId: string) {
    this.#guard();
    this.#refuseWhileSplitting(workId);
    this.#refuseWhileDrafting(workId);
    supervisor.acceptSpec(this.deps, workId);
    await this.#assessAndMaybeDispatch(workId);
  }

  approvePlan(workId: string) {
    this.#guard();
    if (this.#assessments.has(workId)) throw httpError(409, `work ${workId} is being assessed; approve its plan once the assessment has ended`);
    if (supervisor.loadWork(this.deps, workId)?.status === 'rejected') throw httpError(409, `work ${workId} was rejected; reply to it for a new plan`);
    supervisor.approvePlan(this.deps, workId);
    this.#enqueue(workId);
  }

  declinePlan(workId: string): { ok: true } {
    this.#guard();
    const w = supervisor.loadWork(this.deps, workId);
    if (!w) throw httpError(404, `unknown work ${workId}`);
    if (this.#assessments.has(workId)) throw httpError(409, `work ${workId} is being assessed; decline its plan once the assessment has ended`);
    if (w.status !== 'awaiting-approval') throw httpError(409, `work ${workId} has no plan awaiting approval (status: ${w.status})`);
    this.deps.ledger.append({ stream: supervisor.workStream(workId), type: 'work.rejected', actor: 'user', payload: { reason: 'plan declined' } });
    this.#say(workId, 'Plan declined: nothing was started. Reply here to change the request and get a new plan.');
    return { ok: true };
  }

  approvePr(runId: string, ok: boolean) {
    const resolve = this.#pendingPr.get(runId);
    if (!resolve) throw new Error('no pending approval for this run');
    this.#pendingPr.delete(runId);
    resolve(ok);
  }

  /** Operator cancellation of an active run: record it, abort its agents and release a pending PR or design approval. */
  cancelRun(runId: string, reason?: unknown): { ok: true; runId: string } {
    this.#guard();
    if (reason !== undefined && (typeof reason !== 'string' || reason.length > MAX_CANCEL_REASON)) throw httpError(400, `reason must be a string of at most ${MAX_CANCEL_REASON} characters`);
    const run = this.projector.state.runs[runId];
    if (run?.status !== 'running' && run?.status !== 'awaiting-approval') throw httpError(409, `run ${runId} is not active (status: ${run?.status ?? 'unknown'})`);
    const { ledger } = this.deps;
    ledger.append({ stream: runStream(runId), type: 'run.cancelled', actor: 'user', payload: reason ? { reason } : {} });
    ledger.append({ stream: supervisor.workStream(run.workId), type: 'work.finished', actor: 'factory', payload: { status: 'failed', runId } });
    ledger.append({ stream: supervisor.workStream(run.workId), type: 'work.message', actor: 'agent:supervisor', payload: { from: 'supervisor', text: `Cancelled by the operator${reason ? `: ${reason}` : '.'}` } });
    this.#runs.get(runId)?.cancel();
    this.#pendingPr.get(runId)?.(false);
    this.#pendingPr.delete(runId);
    this.#pendingDesign.get(runId)?.(false);
    this.#pendingDesign.delete(runId);
    return { ok: true, runId };
  }

  approveDesign(runId: string, ok: boolean) {
    const resolve = this.#pendingDesign.get(runId);
    if (!resolve) throw httpError(409, 'no pending design approval for this run');
    this.#pendingDesign.delete(runId);
    resolve(ok);
  }

  acknowledge(runId: string, note: string) {
    this.deps.ledger.append({ stream: runStream(runId), type: 'run.acknowledged', actor: 'user', payload: { note } });
  }

  async #assessAndMaybeDispatch(workId: string) {
    await this.#assessThenMaybeDispatch(workId, () => supervisor.assess(this.deps, workId, this.manifest()));
  }

  /**
   * Run an assessment of the work as its newest one; the work then starts afresh rather than resuming an interrupted run.
   * Only the assessment that is still the newest when it ends may start or split the work. Its entry is removed when it ends, also when it throws.
   */
  async #assessThenMaybeDispatch(workId: string, assess: () => Promise<supervisor.WorkState>) {
    const token = Symbol(workId);
    this.#assessments.set(workId, token);
    this.#resumeFor.delete(workId);
    let isLatest: boolean;
    let w: supervisor.WorkState;
    try {
      w = await assess();
    } finally {
      isLatest = this.#assessments.get(workId) === token;
      if (isLatest) this.#assessments.delete(workId);
    }
    if (isLatest) this.#maybeDispatch(w);
  }

  /**
   * Intake started in the background: a Supervisor assessment or a spec draft. idle() waits for it, so a caller never
   * sees the factory idle before submitted work has been assessed. A rejection still surfaces, as before.
   */
  #background(work: Promise<unknown>): void {
    const tracked: Promise<unknown> = work.finally(() => this.#intake.delete(tracked));
    this.#intake.add(tracked);
  }

  #maybeDispatch(w: supervisor.WorkState) {
    if (w.status === 'queued') this.#enqueue(w.id);
    else if (w.status === 'splitting') this.#startSplit(w.id);
  }

  /** Start at most one split per work item; proposeSplit records its own failures as work.rejected. */
  #startSplit(workId: string) {
    if (this.#splits.has(workId)) return;
    const m = this.manifest();
    if (!m) {
      this.deps.ledger.append({ stream: supervisor.workStream(workId), type: 'work.rejected', actor: 'agent:supervisor', payload: { reason: 'no verified environment to split this work item in' } });
      this.#say(workId, 'I couldn\'t propose a split: there is no verified environment. Complete **Setup** with the Analyst, then reply here to try again.');
      return;
    }
    const split = proposeSplit(this.deps, workId, m)
      .catch((err) => console.error(`split of work ${workId} failed:`, err))
      .finally(() => this.#splits.delete(workId));
    this.#splits.set(workId, split);
  }

  #refuseWhileSplitting(workId: string) {
    if (this.#splits.has(workId)) throw httpError(409, `work ${workId}: the Architect is still proposing a split`);
  }

  /** Queue work for dispatch, unless it is already queued or has an active run. */
  #enqueue(workId: string) {
    if (this.#queue.includes(workId) || this.#launched.has(workId)) return;
    this.#queue.push(workId);
    this.#pump();
  }

  #dequeue(workId: string) {
    const queued = this.#queue.indexOf(workId);
    if (queued >= 0) this.#queue.splice(queued, 1);
  }

  /** When dispatch is paused for a driver usage limit, until when (ISO); else null. */
  get quotaHold(): string | null {
    return this.#heldUntil > Date.now() ? new Date(this.#heldUntil).toISOString() : null;
  }

  /** The kind of the hold in force ('billing', 'sign-in' or 'limit'); null whenever quotaHold is. */
  get quotaHoldKind(): HoldKind | null {
    return this.quotaHold ? this.#heldKind : null;
  }

  #hold(workId: string, runId: string, resetAt: string, kind: HoldKind) {
    // The interrupted work goes back to the front of the queue, once, and resumes from the interrupted run.
    if (!this.#queue.includes(workId)) this.#queue.unshift(workId);
    this.#resumeFor.set(workId, runId);
    this.#holdUntil(workId, runId, resetAt, kind);
  }

  /** Pause dispatch until resetAt, unless a hold at least as long is already in force. */
  #holdUntil(workId: string, runId: string, resetAt: string, kind: HoldKind) {
    const until = Date.parse(resetAt);
    if (until <= this.#heldUntil) return;
    this.#heldUntil = until;
    this.#heldKind = kind;
    this.#holdGen++;
    this.deps.ledger.append({ stream: 'factory', type: 'factory.quota.held', actor: 'factory', payload: { until: resetAt, runId, workId, queued: [...this.#queue], ...(kind !== 'limit' ? { kind } : {}) } });
    clearTimeout(this.#holdTimer);
    this.#armHoldTimer(until);
  }

  /** Release the hold when its timer fires at or after `until`; a timer that fires early is re-armed for the time left. */
  #armHoldTimer(until: number) {
    this.#holdTimer = setTimeout(() => {
      if (Date.now() < until) return this.#armHoldTimer(until);
      if (this.#heldKind === 'offline') return void this.#recheckOffline();
      this.#releaseByTimer();
    }, Math.min(MAX_TIMER_MS, Math.max(0, until - Date.now())));
    this.#holdTimer.unref?.();
  }

  #releaseByTimer() {
    this.#heldUntil = 0;
    this.deps.ledger.append({ stream: 'factory', type: 'factory.quota.released', actor: 'factory', payload: { queued: [...this.#queue] } });
    this.#pump();
  }

  /** An offline hold ends only once the connection is back (or can't be checked); while offline it is extended quietly. */
  async #recheckOffline() {
    const gen = this.#holdGen;
    let online = true;
    try {
      online = await this.deps.online();
    } catch {
      // a check that can't run counts as online
    }
    if (gen !== this.#holdGen) return; // released by hand or replaced while the check was pending
    if (online !== false) return this.#releaseByTimer();
    this.#heldUntil = Date.now() + OFFLINE_HOLD_MS;
    this.#armHoldTimer(this.#heldUntil);
  }

  /** Operator override: dispatch again now (for example after upgrading the plan or switching driver). */
  releaseQuotaHold() {
    if (!this.#heldUntil) return false;
    clearTimeout(this.#holdTimer);
    this.#heldUntil = 0;
    this.#holdGen++;
    this.deps.ledger.append({ stream: 'factory', type: 'factory.quota.released', actor: 'user', payload: { queued: [...this.#queue] } });
    this.#pump();
    return true;
  }

  #pump() {
    if (this.#heldUntil > Date.now()) return;
    while (this.#active < this.maxParallelRuns && this.#queue.length) {
      const workId = this.#queue.shift()!;
      const m = this.manifest();
      if (!m) continue;
      // Work held for a usage limit resumes from the run the limit interrupted.
      const from = this.#resumeFor.get(workId);
      this.#resumeFor.delete(workId);
      const handle = this.#launch(workId, m, from ? resumeFrom(this.deps, from, this.projector.state.runs[from]?.costUsd ?? 0) : undefined);
      if (from) this.deps.ledger.append({ stream: runStream(from), type: 'run.superseded', actor: 'factory', payload: { byRunId: handle.runId } });
    }
  }

  #launch(workId: string, m: EnvironmentManifest, resume?: ResumeFrom) {
    this.#active++;
    this.#launched.add(workId);
    const handle = startRun(this.deps, workId, m, {
      awaitPr: (runId) => new Promise<boolean>((resolve) => this.#pendingPr.set(runId, resolve)),
      awaitDesign: (runId) => new Promise<boolean>((resolve) => this.#pendingDesign.set(runId, resolve)),
    }, resume);
    this.#runs.set(handle.runId, handle);
    void handle.done.finally(() => this.#autoAssess(handle.runId)).then((outcome) => {
      this.#runs.delete(handle.runId);
      this.#launched.delete(workId);
      this.#active--;
      if (outcome.usageLimit) this.#hold(workId, handle.runId, outcome.usageLimit.resetAt, holdKind(outcome.usageLimit));
      this.#pump();
    });
    return handle;
  }

  /** An ended run can be assessed once, unless it was abandoned on boot or interrupted by a driver usage limit. */
  #assessable(run?: RunView): boolean {
    if (run?.status === 'interrupted') return false;
    return !!run && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status) && !run.abandonReason && !run.assessment;
  }

  /** Record a self-assessment of a launched run when it ends; never lets a failure reach the run or the queue. */
  #autoAssess(runId: string) {
    try {
      const run = this.projector.state.runs[runId];
      if (!run || !this.#assessable(run)) return;
      let assessment: Assessment;
      try {
        assessment = this.#assess(run);
      } catch (err) {
        this.deps.ledger.append({ stream: runStream(runId), type: 'run.assessment.failed', actor: 'factory', payload: { runId, error: err instanceof Error ? err.message : String(err) } });
        return;
      }
      this.deps.ledger.append({ stream: runStream(runId), type: 'run.assessed', actor: 'factory', payload: { ...assessment } });
    } catch {
      // Assessment is reporting only: a failed append must not affect the run.
    }
  }

  /** Assess an ended run on demand; 404 for an unknown run, 409 when it is active, abandoned or already assessed. */
  assessRun(runId: string): Assessment {
    this.#guard();
    const run = this.projector.state.runs[runId];
    if (!run) throw httpError(404, `unknown run ${runId}`);
    if (!this.#assessable(run)) throw httpError(409, `run ${runId} can't be assessed (status: ${run.status}${run.abandonReason ? ', abandoned' : ''}${run.assessment ? ', already assessed' : ''})`);
    const assessment = this.#assess(run);
    this.deps.ledger.append({ stream: runStream(runId), type: 'run.assessed', actor: 'factory', payload: { ...assessment } });
    return assessment;
  }

  /** Start a new run for a run abandoned by a factory restart or stopped by a usage limit (lifting any hold), reusing its spec, slices and still-valid slice heads. */
  async resumeRun(runId: string): Promise<{ runId: string }> {
    this.#guard();
    const { runs, works } = this.projector.state;
    const run = runs[runId];
    if (!run) throw httpError(404, `unknown run ${runId}`);
    const events = this.deps.ledger.stream(runStream(runId));
    const abandoned = events.find((e) => e.type === 'run.abandoned')?.payload as { reason?: string } | undefined;
    const usageLimited = events.some((e) => e.type === 'run.failed' && (e.payload as { usageLimit?: unknown }).usageLimit);
    if (abandoned?.reason !== RESTART_REASON && !usageLimited) throw httpError(400, `run ${runId} can't be resumed: only runs abandoned by a factory restart or stopped by a usage limit can be resumed (status: ${run.status})`);
    if (events.some((e) => e.type === 'run.superseded')) throw httpError(409, `run ${runId} was already resumed`);
    const active = works[run.workId]?.runIds.some((id) => runs[id]?.status === 'running' || runs[id]?.status === 'awaiting-approval');
    if (active) throw httpError(409, `work item ${run.workId} already has an active run`);
    const m = this.manifest();
    if (!m) throw httpError(409, 'no verified environment manifest');
    // The work may be queued to resume from this same run; the operator's resume replaces that dispatch.
    if (this.#resumeFor.get(run.workId) === runId) {
      this.#resumeFor.delete(run.workId);
      const queued = this.#queue.indexOf(run.workId);
      if (queued >= 0) this.#queue.splice(queued, 1);
    }
    const handle = this.#launch(run.workId, m, resumeFrom(this.deps, runId, run.costUsd));
    this.deps.ledger.append({ stream: runStream(runId), type: 'run.superseded', actor: 'factory', payload: { byRunId: handle.runId } });
    if (usageLimited) this.releaseQuotaHold();
    return { runId: handle.runId };
  }

  /** Record that a person accepts the packages a failed run refused, and start a new run that resumes it. */
  acceptPackages(runId: string): { runId: string } {
    this.#guard();
    const run = this.projector.state.runs[runId];
    if (!run) throw httpError(404, `unknown run ${runId}`);
    const refused = this.deps.ledger.stream(runStream(runId)).filter((e) => e.type === 'packages.refused');
    if (refused.length === 0) throw httpError(400, `run ${runId} refused no packages`);
    const w = supervisor.loadWork(this.deps, run.workId);
    if (w?.status !== 'failed' || w.runIds.at(-1) !== runId) throw httpError(409, `run ${runId} is not the failed last run of work ${run.workId}`);
    if (this.#launched.has(run.workId) || this.#assessments.has(run.workId)) throw httpError(409, `work ${run.workId} is busy`);
    const m = this.manifest();
    if (!m) throw httpError(409, 'no verified environment manifest');
    const findings = refused.flatMap((e) => (e.payload as { findings: string[] }).findings);
    this.deps.ledger.append({ stream: supervisor.workStream(run.workId), type: 'work.packages.accepted', actor: 'user', payload: { runId, findings } });
    const handle = this.#launch(run.workId, m, resumeFrom(this.deps, runId, run.costUsd));
    this.deps.ledger.append({ stream: runStream(runId), type: 'run.superseded', actor: 'factory', payload: { byRunId: handle.runId } });
    return { runId: handle.runId };
  }

  /** Test helper: wait until no intake, run or split is active and nothing is queued. */
  async idle(timeoutMs = 120_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (this.#intake.size > 0 || this.#active > 0 || this.#queue.length > 0 || this.#splits.size > 0) {
      if (Date.now() > until) throw new Error('timeout waiting for factory to go idle');
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}
