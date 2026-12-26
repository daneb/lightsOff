// Plain TypeScript (no JSX/React) so Node's test runner can import it directly.

// Same shape as `PostFn` in ./cancel. Declared here because this file is checked
// by both tsconfigs, which disagree on relative import extensions.
export type PostFn = (path: string, body?: unknown) => Promise<unknown>;

export type AssessmentState = 'ready' | 'failed' | 'pending' | 'none';

export interface AssessmentFacts {
  costUsd: number;
  durationMs: number | null;
  changedLines: number;
  gatesPassed: number;
  gatesFailed: number;
  tripwires: number;
  reruns: Record<string, number>;
}

export interface AssessmentFinding { text: string; evidence: string[] }
export interface AssessmentAction { text: string }

export interface AssessmentView {
  facts: AssessmentFacts;
  wentWell: AssessmentFinding[];
  wentWrong: AssessmentFinding[];
  actions: AssessmentAction[];
}

// `assessment` is typed loosely: the projection reaches the web code untyped,
// and only its presence matters for classifying the state.
export interface AssessableRun {
  status?: string;
  assessment?: unknown;
  assessmentError?: string | null;
  abandonReason?: string;
}

export type RetryResult = { ok: true } | { ok: false; error: string };

const ACTIVE = new Set(['running', 'queued', 'awaiting-approval']);

export function assessmentState(run: AssessableRun): AssessmentState {
  if (run.assessment) return 'ready';
  if (run.assessmentError) return 'failed';
  if (ACTIVE.has(run.status ?? '')) return 'pending';
  return 'none';
}

const formatMinutesSeconds = (ms: number): string => {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}m ${total % 60}s`;
};

export function factsLine(facts: AssessmentFacts): string {
  const gatesTotal = facts.gatesPassed + facts.gatesFailed;
  const parts = [
    `$${facts.costUsd.toFixed(2)}`,
    facts.durationMs === null ? null : formatMinutesSeconds(facts.durationMs),
    `${facts.changedLines} lines`,
    `${facts.gatesPassed}/${gatesTotal} gates`,
    `${facts.tripwires} tripwires`,
  ];
  return parts.filter((p): p is string => p !== null).join(' · ');
}

export async function retryAssessment(post: PostFn, runId: string): Promise<RetryResult> {
  try {
    await post(`/api/runs/${encodeURIComponent(runId)}/assessment`);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message ?? String(e) };
  }
}
