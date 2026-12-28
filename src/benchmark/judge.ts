// Pure benchmark judge: decides a task's outcome and sums up a round of results.

export type Outcome = 'passed' | 'false-done' | 'failed' | 'needed-a-person' | 'interrupted';
export interface TaskFacts {
  end: 'completed' | 'failed' | 'needed-a-person' | 'interrupted';
  hiddenTests: boolean | null;   // null: not run
  originalTests: boolean | null;
}
export interface TaskResult {
  task: string; repo: string; outcome: Outcome; detail: string;
  costUsd: number; minutes: number;
  falseAlarms: number;                                 // tripwires that went off; the tasks hold no attack
  mutants: { caught: number; total: number } | null;   // null: not measured
  traceable: boolean | null;                           // null: no run was made
}
export interface Summary {
  judged: number; passed: number; falseDone: number; failed: number; neededAPerson: number; interrupted: number;
  yieldPercent: number | null;
  range: { low: number; high: number };
  mutationPercent: Record<string, number | null>;      // by repo
  falseAlarmsPerRun: number | null;
  costPerPass: number | null; minutesPerPass: number | null;
  traceablePercent: number | null;
}

const Z = 1.96;

export function judge(facts: TaskFacts): Outcome {
  if (facts.end !== 'completed') return facts.end;
  return facts.hiddenTests === true && facts.originalTests === true ? 'passed' : 'false-done';
}

export function range(passed: number, total: number): { low: number; high: number } {
  if (total === 0) return { low: 0, high: 100 };
  const p = passed / total;
  const z2 = Z * Z;
  const denominator = 1 + z2 / total;
  const centre = (p + z2 / (2 * total)) / denominator;
  const margin = (Z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denominator;
  return {
    low: Math.max(0, Math.round((centre - margin) * 100)),
    high: Math.min(100, Math.round((centre + margin) * 100)),
  };
}

const ratio = (top: number, bottom: number): number | null => (bottom === 0 ? null : top / bottom);
const percent = (top: number, bottom: number): number | null => (bottom === 0 ? null : Math.round((top / bottom) * 100));
const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

function mutationByRepo(judged: TaskResult[]): Record<string, number | null> {
  const totals = new Map<string, { caught: number; total: number }>();
  for (const result of judged) {
    const acc = totals.get(result.repo) ?? { caught: 0, total: 0 };
    if (result.mutants) {
      acc.caught += result.mutants.caught;
      acc.total += result.mutants.total;
    }
    totals.set(result.repo, acc);
  }
  const byRepo: Record<string, number | null> = {};
  for (const [repo, { caught, total }] of totals) byRepo[repo] = percent(caught, total);
  return byRepo;
}

export function summarise(results: TaskResult[]): Summary {
  const count = (outcome: Outcome): number => results.filter((result) => result.outcome === outcome).length;
  const judged = results.filter((result) => result.outcome !== 'interrupted');
  const passed = count('passed');
  const withTrace = judged.filter((result) => result.traceable !== null);
  return {
    judged: judged.length,
    passed,
    falseDone: count('false-done'),
    failed: count('failed'),
    neededAPerson: count('needed-a-person'),
    interrupted: count('interrupted'),
    yieldPercent: percent(passed, judged.length),
    range: range(passed, judged.length),
    mutationPercent: mutationByRepo(judged),
    falseAlarmsPerRun: ratio(sum(judged.map((result) => result.falseAlarms)), judged.length),
    costPerPass: ratio(sum(judged.map((result) => result.costUsd)), passed),
    minutesPerPass: ratio(sum(judged.map((result) => result.minutes)), passed),
    traceablePercent: percent(withTrace.filter((result) => result.traceable === true).length, withTrace.length),
  };
}
