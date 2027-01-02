import type { LedgerEvent } from './ledger.ts';
import type { Assessment } from './assessment.ts';
import type { IssueLink } from '../safety/merge-policy.ts';
import type { InterventionPayload } from './interventions.ts';
import { usageLimit } from '../agents/quota.ts';
import type { WorkKind } from '../agents/supervisor.ts';

/** True when a stage error or gate detail is a driver usage-limit message. */
const isLimitText = (text: unknown): boolean => usageLimit(String(text ?? '')) !== null;

/** Read models folded from the ledger. Rebuildable at any time; never the source of truth. */
export interface StageView {
  stageId: string;
  role: string;
  sliceId: string | null;
  status: 'running' | 'passed' | 'failed' | 'halted' | 'interrupted';
  startedAt: string;
  endedAt?: string;
  driver?: string;
  contractId?: string;
  contractHash?: string;
  gates: { gate: string; passed: boolean; detail: string }[];
  trips: { id: string; severity: string; message: string; seq: number; falseAlarm?: true }[];
  /** `hash` is set when the ledger keeps only the start of the text: the blob with all of it. */
  activity: { ts: string; name: string; text: string; hash?: string }[];
  tools: number;
  tokens: { input: number; output: number };
  costUsd: number;
  diff?: { files: number; lines: number };
  error?: string | null;
  outputKind?: string;
  output?: unknown;
}

export interface RunView {
  id: string;
  workId: string;
  title: string;
  repoId: string;
  track: string;
  status: 'running' | 'awaiting-approval' | 'completed' | 'halted' | 'failed' | 'cancelled' | 'interrupted';
  /** Folded from a truthy `run.failed.usageLimit`: the run was stopped by a driver usage limit. */
  usageLimit?: { resetAt: string; stated: string | null; kind?: string };
  /** Kind of the last valid `run.declined` event; a declined run that completes counts in `kpis.declined`. */
  declined?: 'pr' | 'design';
  startedAt: string;
  endedAt?: string;
  traceId: string;
  plannedStages: string[];
  stages: StageView[];
  slices: { id: string; title: string; status: string; branch?: string; changedLines?: number; files?: number }[];
  trips: { stageId: string; role: string; id: string; severity: string; message: string; ts: string; seq: number; falseAlarm?: true }[];
  /** Seqs of `operator.intervention` events whose payload names this run. */
  interventions: number[];
  audit?: unknown;
  integration?: Record<string, unknown>;
  merge?: { auto: boolean; reasons: string[]; status: 'decided' | 'awaiting-ci' | 'merged' | 'skipped'; prUrl?: string; detail?: string };
  haltReason?: string;
  abandonReason?: string;
  supersededBy?: string;
  acknowledged: boolean;
  spec?: unknown;
  costUsd: number;
  /** run.completed ts minus run.started ts; undefined while the run has not ended. */
  durationMs?: number;
  /** Sum of diff lines of the latest completed developer stage per slice. */
  changedLines: number;
  /** Set while the run is paused for a human decision; cleared on approve/decline/end. */
  pendingApproval?: { kind: 'design' | 'pr'; design?: unknown };
  /** Run id this run resumed from (`run.resumed`). */
  resumedFrom?: string;
  /** Folded from `run.assessed`. */
  assessment?: Assessment;
  /** Folded from `run.assessment.failed`. */
  assessmentError?: string;
  /** Findings of all `packages.refused` events, in order; undefined when there were none. */
  packagesRefused?: string[];
}

export type MergeView = NonNullable<RunView['merge']>;

/** The current merge record; status-only events before a decision get a defensive default. */
function mergeOf(r: RunView): MergeView {
  return r.merge ?? { auto: true, reasons: [], status: 'decided' };
}

/** Only the latest passed developer stage per slice counts, so review-loop reruns are not double-counted. */
function developerChangedLines(stages: StageView[]): number {
  const latest = new Map<string | null, number>();
  for (const st of stages) if (st.role === 'developer' && st.status === 'passed' && st.diff) latest.set(st.sliceId, st.diff.lines);
  let total = 0;
  for (const lines of latest.values()) total += lines;
  return total;
}

export interface WorkView {
  id: string;
  title: string;
  repoId: string | null;
  status: string;
  createdAt: string;
  messages: { from: string; text: string; ts: string; kind?: string }[];
  scope?: unknown;
  complexity?: unknown;
  plan?: unknown;
  split?: { items: unknown[] };
  spec?: unknown;
  specAccepted: boolean;
  runIds: string[];
  grants: string[];
  issue?: IssueLink;
  /** The split parent this work was created from. */
  parentId?: string;
  /** Work ids this work builds on (absent when it builds on none). */
  dependsOn?: string[];
  /** Child works created when this work's split was approved. */
  children?: { key: string; workId: string }[];
  /** The issue picker started this work. */
  picked?: true;
  /** Set only for `tests-only` work; ordinary work has no `kind` key. */
  kind?: WorkKind;
}

export interface FactoryState {
  head: { seq: number; hash: string };
  setup: {
    status: 'not-started' | 'interviewing' | 'probing' | 'verified' | 'blocked';
    step: number;
    messages: { from: string; text: string; ts: string }[];
    draft?: unknown;
    manifest?: unknown;
    probes: { id: string; target: string; ok: boolean; required: boolean; detail: string; output?: string; hint?: string; ts: string }[];
  };
  works: Record<string, WorkView>;
  runs: Record<string, RunView>;
  interventions: { seq: number; ts: string; payload: InterventionPayload }[];
  kpis: { runs: number; completed: number; halted: number; failed: number; interrupted: number; cancelled: number; declined: number; tripwires: number; gatesPassed: number; gatesFailed: number; avgPrLines: number; prs: number; costUsd: number; events: number };
}

export function emptyState(): FactoryState {
  return {
    head: { seq: 0, hash: '0'.repeat(64) },
    setup: { status: 'not-started', step: 0, messages: [], probes: [] },
    works: {},
    runs: {},
    interventions: [],
    kpis: { runs: 0, completed: 0, halted: 0, failed: 0, interrupted: 0, cancelled: 0, declined: 0, tripwires: 0, gatesPassed: 0, gatesFailed: 0, avgPrLines: 0, prs: 0, costUsd: 0, events: 0 },
  };
}

/** How much of a tool call's input the ledger keeps; an input this long may have been cut. */
const TOOL_INPUT_KEPT = 400;

export class Projector {
  state = emptyState();
  #prLines: number[] = [];
  /** Per run: failed gates whose detail is a usage-limit message, taken back out of gatesFailed if the run turns out interrupted. */
  #limitGates = new Map<string, number>();
  /** Per stage: its work folder, left out of the paths in the activity so the part that matters shows. */
  #workFolders = new Map<string, string[]>();

  applyAll(events: LedgerEvent[]): this {
    for (const e of events) this.apply(e);
    return this;
  }

  apply(e: LedgerEvent): void {
    const s = this.state;
    const p = e.payload as Record<string, any>;
    s.head = { seq: e.seq, hash: e.hash };
    s.kpis.events = e.seq;

    if (e.stream === 'factory' && e.type === 'operator.intervention') {
      this.#intervention(e.seq, e.ts, p as InterventionPayload);
      return;
    }

    if (e.stream === 'env') {
      const st = s.setup;
      switch (e.type) {
        case 'env.session.started': st.status = 'interviewing'; st.messages = []; st.probes = []; st.step = 0; break;
        case 'env.step': st.step = p.step; break;
        case 'env.message': st.messages.push({ from: p.from, text: p.text, ts: e.ts }); break;
        case 'env.manifest.drafted': st.draft = p.draft; break;
        case 'env.probe.started': st.status = 'probing'; st.probes = []; break;
        case 'env.probe.result': st.probes.push({ id: p.id, target: p.target, ok: p.ok, required: p.required, detail: p.detail, output: p.output, hint: p.hint, ts: e.ts }); break;
        case 'env.manifest.verified': st.status = 'verified'; st.manifest = p.manifest; break;
        case 'env.manifest.blocked': st.status = 'blocked'; break;
      }
      return;
    }

    if (e.stream.startsWith('work:')) {
      const id = e.stream.slice(5);
      if (e.type === 'work.created') {
        s.works[id] = { id, title: p.title, repoId: p.repoId, status: 'scoping', createdAt: e.ts, messages: [], specAccepted: false, runIds: [], grants: p.grants ?? [], ...(p.issue ? { issue: p.issue } : {}), ...(p.parentId ? { parentId: p.parentId } : {}), ...(p.dependsOn ? { dependsOn: p.dependsOn } : {}), ...(p.picked === true ? { picked: true as const } : {}), ...(p.kind === 'tests-only' ? { kind: 'tests-only' as const } : {}) };
        return;
      }
      const w = s.works[id];
      if (!w) return;
      switch (e.type) {
        case 'work.message': w.messages.push({ from: p.from, text: p.text, ts: e.ts, kind: p.kind }); break;
        case 'work.scope.assessed': w.scope = p.assessment; if (!p.assessment.ready) w.status = 'needs-info'; break;
        case 'work.complexity.assessed': w.complexity = p.assessment; break;
        case 'work.spec.drafted': w.spec = p.spec; w.status = 'spec-review'; break;
        case 'work.spec.accepted': w.specAccepted = true; break;
        case 'work.plan.proposed': w.plan = p.plan; w.status = p.plan.needsApproval ? 'awaiting-approval' : 'queued'; break;
        case 'work.plan.approved': w.status = 'queued'; break;
        case 'work.split.needed': w.status = 'splitting'; break;
        case 'work.split.proposed': w.split = { items: p.items }; w.status = 'split-proposed'; break;
        case 'work.split.approved': w.children = p.children; w.status = 'split'; break;
        case 'work.blocked': w.status = 'blocked'; break;
        case 'work.rejected': w.status = 'rejected'; break;
        case 'work.dispatched': w.runIds.push(p.runId); w.status = 'running'; break;
        case 'work.finished': w.status = p.status; break;
      }
      // Supervisor/spec agents also emit stage-like telemetry on work streams; ignore for KPIs.
      return;
    }

    if (e.stream.startsWith('run:')) {
      const id = e.stream.slice(4);
      if (e.type === 'run.started') {
        s.runs[id] = { id, workId: p.workId, title: p.title ?? '', repoId: p.repoId, track: p.track, status: 'running', startedAt: e.ts, traceId: p.traceId, plannedStages: p.stages, stages: [], slices: [], trips: [], interventions: [], acknowledged: false, costUsd: 0, changedLines: 0 };
        s.kpis.runs++;
        return;
      }
      const r = s.runs[id];
      if (!r) return;
      const stage = (sid: string) => r.stages.find((x) => x.stageId === sid);
      switch (e.type) {
        case 'stage.started':
          r.stages.push({ stageId: p.stageId, role: p.role, sliceId: p.sliceId, status: 'running', startedAt: e.ts, gates: [], trips: [], activity: [], tools: 0, tokens: { input: 0, output: 0 }, costUsd: 0 });
          break;
        case 'contract.issued': {
          const st = stage(p.stageId);
          if (st) { st.contractId = p.contract.contractId; st.contractHash = p.contract.hash; st.driver = p.driver; }
          break;
        }
        case 'tripwire.armed':
          this.#workFolders.set(p.stageId, [p.cwdReal, p.cwd].filter(Boolean));
          break;
        case 'agent.telemetry': {
          const st = r.stages.find((x) => x.stageId === p.attributes?.['stage.id']);
          if (!st) break;
          const a = p.attributes;
          if (p.name === 'tool.call') st.tools++;
          if (p.name === 'llm.usage') {
            st.tokens.input = Math.max(st.tokens.input, a['llm.input_tokens'] ?? 0);
            st.tokens.output = Math.max(st.tokens.output, a['llm.output_tokens'] ?? 0);
          }
          const input = String(a['tool.input'] ?? '');
          let text = p.name === 'tool.call' ? `${a['tool.name']} ${input}` : String(a.text ?? '');
          for (const folder of this.#workFolders.get(st.stageId) ?? []) text = text.replaceAll(`${folder}/`, '');
          const hash = p.name === 'tool.call' ? (input.length >= TOOL_INPUT_KEPT ? a['tool.input_hash'] : undefined) : a.text_hash;
          if (text) { st.activity.push({ ts: e.ts, name: p.name, text, ...(hash ? { hash } : {}) }); if (st.activity.length > 30) st.activity.shift(); }
          break;
        }
        case 'agent.output': {
          const st = stage(p.stageId);
          if (st) { st.costUsd = p.usage?.costUsd ?? 0; st.outputKind = p.outputKind; st.output = p.output; }
          r.costUsd += p.usage?.costUsd ?? 0;
          s.kpis.costUsd += p.usage?.costUsd ?? 0;
          break;
        }
        case 'gate.evaluated': {
          const st = stage(p.stageId);
          if (st) st.gates.push({ gate: p.gate, passed: p.passed, detail: p.detail });
          if (p.passed) { s.kpis.gatesPassed++; break; }
          if (!isLimitText(p.detail)) { s.kpis.gatesFailed++; break; }
          if (r.usageLimit) break;
          s.kpis.gatesFailed++;
          this.#limitGates.set(id, (this.#limitGates.get(id) ?? 0) + 1);
          break;
        }
        case 'tripwire.tripped': {
          const st = stage(p.stageId);
          if (st) st.trips.push({ id: p.id, severity: p.severity, message: p.message, seq: e.seq });
          r.trips.push({ stageId: p.stageId, role: p.role, id: p.id, severity: p.severity, message: p.message, ts: e.ts, seq: e.seq });
          s.kpis.tripwires++;
          break;
        }
        case 'stage.completed':
        case 'stage.failed': {
          const st = stage(p.stageId);
          if (st) {
            st.status = e.type === 'stage.completed' ? 'passed' : p.halted ? 'halted' : r.usageLimit && isLimitText(p.error) ? 'interrupted' : 'failed';
            st.endedAt = e.ts; st.error = p.error; st.diff = p.diff;
          }
          r.changedLines = developerChangedLines(r.stages);
          break;
        }
        case 'run.spec': r.spec = p.spec; break;
        case 'run.slices': r.slices = p.slices.map((x: any) => ({ id: x.id, title: x.title, status: 'pending' })); break;
        case 'slice.started': { const sl = r.slices.find((x) => x.id === p.sliceId); if (sl) { sl.status = 'running'; sl.branch = p.branch; } break; }
        case 'slice.completed': {
          const sl = r.slices.find((x) => x.id === p.sliceId);
          if (sl) { sl.status = 'done'; sl.changedLines = p.changedLines; sl.files = p.files.length; }
          this.#prLines.push(p.changedLines);
          s.kpis.prs++;
          s.kpis.avgPrLines = Math.round(this.#prLines.reduce((a, b) => a + b, 0) / this.#prLines.length);
          break;
        }
        case 'run.awaiting-approval':
          r.status = 'awaiting-approval';
          r.pendingApproval = p.kind === 'design' ? { kind: 'design', design: p.design } : { kind: 'pr' };
          break;
        case 'run.approved': case 'run.declined':
          r.status = 'running'; r.pendingApproval = undefined;
          if (e.type === 'run.declined' && (p.kind === 'pr' || p.kind === 'design')) r.declined = p.kind;
          break;
        case 'run.integrated': r.integration = p; break;
        case 'integration.merge-decision': r.merge = { auto: p.auto, reasons: p.reasons ?? [], status: 'decided', prUrl: p.prUrl }; break;
        case 'integration.awaiting-ci': r.merge = { ...mergeOf(r), status: 'awaiting-ci' }; break;
        case 'integration.merged': r.merge = { ...mergeOf(r), status: 'merged' }; break;
        case 'integration.merge-skipped': r.merge = { ...mergeOf(r), status: 'skipped', detail: p.detail }; break;
        case 'run.halted': r.haltReason = p.reason; break;
        case 'run.failed':
          r.haltReason = p.error;
          if (p.usageLimit) this.#interrupt(r, p.usageLimit);
          break;
        case 'run.acknowledged': r.acknowledged = true; break;
        case 'run.superseded': r.supersededBy = p.byRunId; break;
        case 'audit.report': r.audit = p.report; break;
        case 'run.resumed': r.resumedFrom = p.fromRunId; break;
        case 'packages.refused': r.packagesRefused = [...(r.packagesRefused ?? []), ...(p.findings ?? [])]; break;
        case 'run.assessed': r.assessment = p as Assessment; r.assessmentError = undefined; break;
        case 'run.assessment.failed': r.assessmentError = p.error; break;
        case 'run.completed':
        case 'run.abandoned':
        case 'run.cancelled':
          r.status = e.type === 'run.abandoned' ? 'failed' : e.type === 'run.cancelled' ? 'cancelled' : p.status;
          if (e.type === 'run.completed' && r.status === 'failed' && r.usageLimit) r.status = 'interrupted';
          r.endedAt = e.ts;
          if (e.type === 'run.completed') r.durationMs = Date.parse(e.ts) - Date.parse(r.startedAt);
          if (e.type === 'run.abandoned') r.abandonReason = p.reason;
          r.pendingApproval = undefined;
          for (const st of r.stages) if (st.status === 'running') { st.status = 'failed'; st.endedAt = e.ts; }
          for (const sl of r.slices) if (sl.status === 'running' || sl.status === 'pending') sl.status = r.status === 'completed' ? sl.status : 'stopped';
          if (e.type === 'run.cancelled') s.kpis.cancelled++;
          else if (e.type === 'run.completed' && r.declined) s.kpis.declined++;
          else if (r.status === 'completed') s.kpis.completed++;
          else if (r.status === 'halted') s.kpis.halted++;
          else if (r.status === 'interrupted') s.kpis.interrupted++;
          else s.kpis.failed++;
          break;
      }
    }
  }

  /** Record an operator intervention, link it to its run and flag a false-alarm trip. */
  #intervention(seq: number, ts: string, payload: InterventionPayload): void {
    this.state.interventions.push({ seq, ts, payload });
    const r = payload.runId && Object.hasOwn(this.state.runs, payload.runId) ? this.state.runs[payload.runId] : undefined;
    if (!r) return;
    r.interventions.push(seq);
    if (payload.kind !== 'false-alarm') return;
    for (const t of [...r.trips, ...r.stages.flatMap((st) => st.trips)]) if (t.seq === payload.tripSeq) t.falseAlarm = true;
  }

  /** Mark a run as stopped by a driver usage limit; only the factory's own `run.failed.usageLimit` triggers this. */
  #interrupt(r: RunView, limit: { resetAt: string; stated?: string | null; kind?: string }): void {
    r.usageLimit = { resetAt: limit.resetAt, stated: limit.stated ?? null, ...(limit.kind ? { kind: limit.kind } : {}) };
    this.state.kpis.gatesFailed -= this.#limitGates.get(r.id) ?? 0;
    this.#limitGates.delete(r.id);
    for (const st of r.stages) if (st.status === 'failed' && isLimitText(st.error)) st.status = 'interrupted';
  }
}
