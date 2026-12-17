import type { RunView } from './projections.ts';

/** Pure, deterministic rule engine: RunView in, Assessment (the `run.assessed` payload) out. */
export interface Finding { key: string; kind: 'gate' | 'tripwire' | 'halt' | 'rerun' | 'cancelled' | 'well'; text: string; evidence: string[] }

export interface Action { key: string; text: string }

export interface AssessmentFacts {
  costUsd: number;
  durationMs: number | null;
  changedLines: number;
  gatesPassed: number;
  gatesFailed: number;
  tripwires: number;
  reruns: Record<string, number>;
}

export interface Assessment {
  version: 1;
  runId: string;
  status: 'completed' | 'halted' | 'failed' | 'cancelled';
  resumedFrom?: string;
  facts: AssessmentFacts;
  wentWell: Finding[];
  wentWrong: Finding[];
  actions: Action[];
}

const ACTION_TEXT: Record<Exclude<Finding['kind'], 'well'>, string> = {
  gate: 'Investigate the failing gate and tighten tests or design before implementation.',
  tripwire: 'Review the contract scope and the agent prompt that led to the tripwire.',
  halt: 'Look at the halted or failed stage and fix its root cause before rerunning.',
  rerun: 'Reduce rework: clarify acceptance criteria so stages pass first time.',
  cancelled: 'Record why the run was cancelled and adjust scoping to avoid it.',
};

const byKey = <T extends { key: string }>(a: T, b: T) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** Collects findings, deduping by key and merging evidence. */
class FindingSet {
  #map = new Map<string, Finding>();

  add(kind: Finding['kind'], subject: string, text: string, evidence: string[]): void {
    const key = `${kind}:${subject}`;
    const existing = this.#map.get(key);
    if (existing) existing.evidence = [...new Set([...existing.evidence, ...evidence])];
    else this.#map.set(key, { key, kind, text, evidence: [...new Set(evidence)] });
  }

  has(kind: Finding['kind']): boolean {
    return [...this.#map.values()].some((f) => f.kind === kind);
  }

  list(): Finding[] {
    return [...this.#map.values()].map((f) => ({ ...f, evidence: [...f.evidence].sort() })).sort(byKey);
  }
}

function stageCounts(run: RunView, role: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const st of run.stages) if (st.role === role && st.sliceId !== null) counts.set(st.sliceId, (counts.get(st.sliceId) ?? 0) + 1);
  return counts;
}

function durationOf(run: RunView): number | null {
  if (run.durationMs !== undefined) return run.durationMs;
  if (run.endedAt) return Date.parse(run.endedAt) - Date.parse(run.startedAt);
  return null;
}

export function assessRun(run: RunView): Assessment {
  const wrong = new FindingSet();
  let gatesPassed = 0;
  let gatesFailed = 0;

  for (const st of run.stages) {
    for (const g of st.gates) {
      if (g.passed) { gatesPassed++; continue; }
      gatesFailed++;
      wrong.add('gate', g.gate, `Gate ${g.gate} failed.`, [st.stageId, g.gate]);
    }
  }
  for (const t of run.trips) wrong.add('tripwire', t.id, `Tripwire ${t.id} tripped.`, [t.stageId, t.id]);

  if (run.status === 'halted' || run.status === 'failed') {
    const stopped = run.stages.filter((st) => st.status === 'halted' || st.status === 'failed');
    const last = run.stages[run.stages.length - 1];
    for (const st of stopped.length ? stopped : last ? [last] : []) wrong.add('halt', st.role, `Run ${run.status} at the ${st.role} stage.`, [st.stageId]);
  }

  const roles = [...new Set(run.stages.map((st) => st.role))].sort();
  for (const role of roles) {
    const repeated = [...stageCounts(run, role)].filter(([, n]) => n > 1).sort(([a], [b]) => (a < b ? -1 : 1));
    if (!repeated.length) continue;
    const counts = repeated.map(([slice, n]) => `${slice} ran ${n} times`).join(', ');
    wrong.add('rerun', role, `The ${role} stage was rerun: ${counts}.`, repeated.map(([slice]) => slice));
  }

  if (run.status === 'cancelled') wrong.add('cancelled', 'run', 'The run was cancelled.', []);

  const well = new FindingSet();
  if (!wrong.has('gate')) well.add('well', 'gates', 'Every gate passed.', []);
  if (!wrong.has('tripwire')) well.add('well', 'tripwires', 'No tripwires were tripped.', []);
  if (!wrong.has('rerun')) well.add('well', 'reruns', 'No stage needed a rerun.', []);

  const wentWrong = wrong.list();
  const reruns = Object.fromEntries([...stageCounts(run, 'developer')].sort(([a], [b]) => (a < b ? -1 : 1)));

  return {
    version: 1,
    runId: run.id,
    status: run.status as Assessment['status'],
    ...(run.resumedFrom !== undefined ? { resumedFrom: run.resumedFrom } : {}),
    facts: { costUsd: run.costUsd, durationMs: durationOf(run), changedLines: run.changedLines, gatesPassed, gatesFailed, tripwires: run.trips.length, reruns },
    wentWell: well.list(),
    wentWrong,
    actions: wentWrong.map((f) => ({ key: f.key, text: ACTION_TEXT[f.kind as keyof typeof ACTION_TEXT] })),
  };
}
