import type { Factory } from '../agents/orchestrator.ts';
import type { DriverName } from '../core/config.ts';
import type { EnvironmentManifest } from '../contracts/schemas.ts';
import type { RunView, WorkView } from '../core/projections.ts';

export interface TaskRepo { name: string; location: string; testCommand: string; installCommand?: string }
export interface Ended {
  end: 'completed' | 'failed' | 'needed-a-person' | 'interrupted';
  detail: string; workId: string; runId: string | null; minutes: number;
}

const PERSON_NEEDED = new Set(['needs-info', 'spec-review', 'awaiting-approval', 'split-proposed', 'blocked', 'rejected']);
const TURN_MS = 200;
const SETTLE_MS = 60_000;

/** Write and verify a manifest that names exactly this one repo and driver, with no push and no PR. */
export async function setUp(factory: Factory, repo: TaskRepo, driver: DriverName): Promise<void> {
  const { budgets, integration } = factory.deps.config;
  const manifest: EnvironmentManifest = {
    driver: { name: driver, ssoConfirmed: true },
    repos: [{ id: repo.name, name: repo.name, location: repo.location, testCommand: repo.testCommand, ...(repo.installCommand ? { installCommand: repo.installCommand } : {}) }],
    credentials: [],
    permissions: { push: false, openPr: 'none', branchPrefix: integration.branchPrefix },
    constraints: { maxChangedLines: budgets.maxChangedLines, maxFiles: budgets.maxFiles },
    notes: [],
  };
  factory.startSetup();
  factory.editDraft(manifest);
  const ok = await factory.verify();
  if (!ok || factory.projector.state.setup.status !== 'verified') throw new Error(`setup of ${repo.name} could not be verified`);
}

type Verdict = Pick<Ended, 'end' | 'detail'>;

/** The first matching rule of the classification table, or null while the work is still going. */
function classify(work: WorkView, run: RunView | undefined, idle: boolean): Verdict | null {
  if (work.status === 'waiting-quota') return { end: 'interrupted', detail: `the driver could not go on: ${run?.haltReason ?? ''}` };
  if (PERSON_NEEDED.has(work.status)) return { end: 'needed-a-person', detail: `${work.status}: ${work.messages.at(-1)?.text ?? ''}` };
  if (run?.pendingApproval) return { end: 'needed-a-person', detail: `approval of the ${run.pendingApproval.kind}` };
  if (!idle) return null;
  if (run?.status === 'completed') return { end: 'completed', detail: '' };
  return { end: 'failed', detail: run ? (run.haltReason ?? `the run is ${run.status}`) : 'missing' };
}

async function isIdle(factory: Factory): Promise<boolean> {
  try {
    await factory.idle(TURN_MS);
    return true;
  } catch {
    return false;
  }
}

/** Submit one task as a request and wait until it reaches a classified end. */
export async function drive(factory: Factory, task: { title: string; request: string; repoId: string }, timeoutMs: number): Promise<Ended> {
  const started = Date.now();
  const workId = await factory.submitWork({ ...task, mode: 'request' });
  const lastRun = () => {
    const runId = factory.projector.state.works[workId]?.runIds.at(-1);
    return runId ? factory.projector.state.runs[runId] : undefined;
  };
  let verdict: Verdict | null = null;
  while (!verdict) {
    const idle = await isIdle(factory);
    verdict = classify(factory.projector.state.works[workId], lastRun(), idle);
    if (!verdict && Date.now() - started >= timeoutMs) verdict = { end: 'failed', detail: 'it took too long' };
  }
  const run = lastRun();
  if (run && (run.status === 'running' || run.status === 'awaiting-approval')) {
    factory.cancelRun(run.id);
    await factory.idle(SETTLE_MS);
  }
  return { ...verdict, workId, runId: run?.id ?? null, minutes: (Date.now() - started) / 60_000 };
}
