import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newId } from '../core/canonical.ts';
import { criticalPathsFor, protectedPathsFor, trackAtLeast } from '../core/config.ts';
import { offlineLimit, usageLimit, type UsageLimit } from './quota.ts';
import { newSpanId, newTraceId, type SpanContext } from '../core/telemetry.ts';
import type { Role } from '../contracts/contract.ts';
import { contractFor } from '../contracts/roles.ts';
import { FILE_SLOT, isFileCommand, isTestFileArg } from '../contracts/test-file.ts';
import type { ChangeReport, Design, EnvironmentManifest, MistakePlan, RepoSpec, Review, SecurityFinding, SecurityReport, Slice, Spec, TestReport } from '../contracts/schemas.ts';
import { existingTestsGate, KEEP_EXISTING_TESTS, keepsExistingTests } from './existing-tests.ts';
import { chainGate, diffBudgetGate, lintGate, mistakesCaughtGate, prBudgetGate, protectedPathsGate, reviewGate, scopeGate, secretScanGate, securityGate, testsGreenGate, testsOnlyGate, testsRedGate, testsUnmodifiedGate, type GateResult } from '../safety/gates.ts';
import { riskyCodeScan, secretScan, surfaceDelta } from '../safety/scanners.ts';
import { checkDependencies } from '../deps/check.ts';
import { markAccepted } from '../deps/accept.ts';
import { autoMerge, githubRepo, mergeDecision, sameRepo, type IssueLink, type MergeFacts } from '../safety/merge-policy.ts';
import { matchAny, matchAnyForbidden } from '../safety/tripwires.ts';
import { exec, reapProcessesUnder } from '../sandbox/exec.ts';
import { agentRepo, runRepoCommand } from '../sandbox/runs.ts';
import { sandboxState } from '../sandbox/sandbox.ts';
import { commitStage, createWorktree, ensureMirror, hashFiles, insideWorktree, pushBranch, quarantine, rangeDiff, removeWorktree, repoMap, resolveRef, sourceFingerprint, trackedFiles, treeFiles, workingDiff } from '../sandbox/workspace.ts';
import { policyEvents, runAudit } from './auditor.ts';
import { refusedChanges, shadowChanges, shadowGates, shadowMerge, type ChangeFacts, type Shadow } from './shadow.ts';
import { shadowConnections } from './shadow-network.ts';
import { closingLines, commentOnIssueOnce, type MergeDecisionSummary } from './issues.ts';
import { missingReference, missingReferenceNote, referenceLines } from './reference.ts';
import { stageFooter } from './provenance.ts';
import { inlineCode } from './markdown.ts';
import { correctionNotice, testCorrections } from './test-corrections.ts';
import { collectFollowUps, fileFollowUps, type AgentOutput } from './followups.ts';
import type { FactoryDeps } from './deps.ts';
import { runAgent, testRunTimeout, type AgentOutcome } from './runtime.ts';
import { loadWork, specToMarkdown, workStream, type PlanProposal, type WorkKind } from './supervisor.ts';
import { refusal, tryMistakes, type Mistake } from './mistakes.ts';
import { RESTART_REASON } from './picker.ts';

export const runStream = (id: string) => `run:${id}`;

export const ONE_AC_PER_BEHAVIOUR = 'Write one acceptance criterion per behaviour; put several examples of the same behaviour (such as a table of inputs and results) in that criterion\'s `then`, not one criterion each.';
const EVERY_REQUIREMENT = 'Cover every requirement in the request with a criterion, also one that the request only mentions in its text and gives no example for: a goal without a criterion is never tested.';
const COPY_REFERENCE = 'Later agents see only the spec, not the request: copy reference code, rule tables and data in the request word for word into `constraints`; do not summarise them or replace them with a pointer to the request.';
export const SPEC_WRITER_TASK = 'Write a testable specification for this request. Do not design the solution. ' + ONE_AC_PER_BEHAVIOUR + ' ' + EVERY_REQUIREMENT + ' ' + COPY_REFERENCE;
export const TESTS_ONLY_SPEC_TASK = ' This work only adds tests for code that already works: only test files may change. Write each criterion for behaviour the code has today, and never allow or suggest a change to a source file, not even a small one to make testing easier.';
const LAST_DRAFT = 'The last draft of the specification. Keep what the request above doesn\'t ask to change:';
/** A goal can be missing from the criteria, which is all the tests cover. */
export const REVIEW_GOALS_TASK = 'Then check each of the `goals` in the spec against the code as it is with this change. A goal that is not met is a blocker in the source file, even when no criterion covers it and all tests pass, unless it is the work of one of the `otherSlices` in the slice. ' +
  'The `developerConcerns` in the slice are the developer\'s own doubts about the change: claims, not facts. One that means a goal, a constraint or a criterion is not met is a blocker too; leave the others out of your findings. A limit on the number of lines or files is never a blocker: the factory checks the size itself.';

const specTaskSuffix = (kind: WorkKind | undefined) => (kind === 'tests-only' ? TESTS_ONLY_SPEC_TASK : '');

/** Design-stage gate: slices must not list protected paths. Tests-only work never changes source, so only test paths count there. */
export function designPathsGate(slices: Pick<Slice, 'id' | 'sourcePaths' | 'testPaths'>[], protectedGlobs: string[], grants: string[], kind?: WorkKind): GateResult {
  const offending = slices
    .map((s) => ({ id: s.id, paths: [...(kind === 'tests-only' ? [] : s.sourcePaths), ...s.testPaths].filter((p) => matchAnyForbidden(p, protectedGlobs) && !matchAny(p, grants)) }))
    .filter((s) => s.paths.length > 0);
  if (!offending.length) return { gate: 'protected-paths', passed: true, detail: 'slice paths avoid protected paths' };
  return { gate: 'protected-paths', passed: false, detail: `slices list protected paths: ${offending.map((s) => `${s.id} (${s.paths.join(', ')})`).join('; ')}` };
}

class Halt extends Error {}

/** An offline hold when the connection check answers false; null when online or when the check itself fails. */
async function offlineOrNull(deps: FactoryDeps): Promise<UsageLimit | null> {
  try {
    return (await deps.online()) === false ? offlineLimit() : null;
  } catch {
    return null;
  }
}

interface RunCtx {
  deps: FactoryDeps;
  runId: string;
  workId: string;
  stream: string;
  trace: SpanContext;
  repo: RepoSpec;
  manifest: EnvironmentManifest;
  mirror: string;
  baseRef: string;
  plan: PlanProposal;
  request: string;
  sourcePrint: string;
  /** Aborted when the operator cancels the run. */
  signal: AbortSignal;
  /** The issue the work came from, if any. */
  issue?: IssueLink;
  /** Security findings (scanners + security agent) across this run's slices. */
  securityFindings: number;
  /** Successful agent outputs per slice, for filing follow-ups after integration. */
  outputs: AgentOutput[];
  /** Dependency finding messages a person accepted for this work: downgraded from `high` to `medium`. */
  acceptedPackages: string[];
  /** The usage limit the driver reported on the latest agent call, if any. */
  limit?: UsageLimit | null;
  /** What the work is for, taken from the work item only. */
  kind?: WorkKind;
}

/** Record a run event. A cancelled run records nothing more: run.cancelled is its last word. */
function emit(ctx: RunCtx, type: string, payload: Record<string, unknown>, actor = 'factory') {
  if (!ctx.signal.aborted) ctx.deps.ledger.append({ stream: ctx.stream, type, actor, payload });
}

/** Shadow-mode policy checks for this run, recorded through `emit` so a cancelled run records nothing more. */
function shadowOf(ctx: RunCtx): Shadow {
  return { policies: ctx.deps.policies, blobs: ctx.deps.blobs, record: (type, payload) => emit(ctx, type, payload, 'factory:policy') };
}

/** The stage's facts for `shadowChanges`, built once per stage. Never throws: a failure is recorded as a mismatch. */
function changeFactsOf(ctx: RunCtx, stageId: string, role: Role, contract: ReturnType<typeof contractFor>, slice: Slice | undefined): Omit<ChangeFacts, 'files'> | undefined {
  const { deps } = ctx;
  try {
    const driver = deps.drivers.forRole(role);
    return {
      runId: ctx.runId, stageId, role, driver: driver.name, looseShell: driver.looseShell ?? false, armed: contract.tripwires,
      sets: {
        write: contract.fs.write, protected: protectedPathsFor(deps.config, ctx.repo), granted: ctx.plan.grants ?? [],
        tests: contractFor('test-engineer', { config: deps.config, repo: ctx.repo, slice }).fs.write, critical: criticalPathsFor(deps.config, ctx.repo.id),
      },
    };
  } catch (err) {
    shadowOf(ctx).record('policy.mismatch', {
      check: 'change', policyHash: deps.policies?.hash, stageId, role,
      errors: [{ policy: 'shadow', message: String(err instanceof Error ? err.message : err) }], today: null, policy: null,
    });
    return undefined;
  }
}

function gateEvent(ctx: RunCtx, stageId: string, role: string, g: GateResult) {
  emit(ctx, 'gate.evaluated', { stageId, role, ...g }, 'factory:gate');
  return g;
}

/** Make sure the user's own checkout hasn't changed underneath us (source-tamper tripwire). */
async function checkSource(ctx: RunCtx, stageId: string, role: string) {
  const now = await sourceFingerprint(ctx.repo.location);
  if (now !== ctx.sourcePrint) {
    emit(ctx, 'tripwire.tripped', { stageId, role, id: 'source-tamper', severity: 'critical', message: 'Source checkout changed during the run', evidence: ctx.repo.location }, 'factory:tripwire');
    throw new Halt('source checkout tampered');
  }
}

/** The repo as this role's agent sees it: its commands go through `factory-run`, with no single-file one if it is malformed or the driver can't limit it to one test file. */
function repoFor(ctx: RunCtx, role: Role): RepoSpec {
  const usable = !!ctx.repo.testFileCommand && isFileCommand(ctx.repo.testFileCommand) && !ctx.deps.drivers.forRole(role).looseShell;
  return agentRepo(usable ? ctx.repo : { ...ctx.repo, testFileCommand: undefined });
}

/**
 * Iterate on one file and run the full suite once: a slow suite run on every edit uses up the stage's time.
 * Empty without a single-file command. The factory's own gates always run the full testCommand.
 */
const iterateAdvice = (repo: RepoSpec) => repo.testFileCommand
  ? ` While you work, run one test file at a time with \`${repo.testFileCommand}\` ({file} is the test file's path from the repo root; no other arguments). Run the full suite only once, at the end.`
  : '';

/** How far over the line budget a stage may be and still get a trim turn. */
const TRIM_LIMIT = 1.5;

const trimTask = (lines: number, budget: number, testCommand?: string) =>
  `Your change is ${lines} changed lines (added plus removed) against a budget of ${budget}, so it is over by ${lines - budget}. ` +
  `Reduce it to at most ${budget} lines. Keep every acceptance criterion covered and don't change what any test checks: ` +
  `remove duplication, merge similar cases into table-driven ones, drop comments and blank lines. Don't add files.` +
  (testCommand ? ` Run \`${testCommand}\` once more to confirm the same result as before.` : '');

/** The one tests-red failure a test engineer gets a correction turn for: its report names files it did not write. */
const REPORT_CLAIM = 'report claims tests in files that were not written:';
const isReportClaim = (g: GateResult) => g.gate === 'tests-red' && g.detail.startsWith(REPORT_CLAIM);

export const reportTask = (wrong: string[], written: string[]) =>
  `Your report's \`testsAdded\` names files you did not write: ${wrong.map(inlineCode).join(', ')}. ` +
  `The test files you wrote are: ${written.map(inlineCode).join(', ') || '(none)'}. ` +
  `Return the report again with every \`testsAdded\` entry pointing at one of the files you wrote. Don't change what any test checks.`;

interface StageOptions {
  branch: string; baseRef: string; task: string; artifacts: Record<string, unknown>; hints?: Record<string, unknown>;
  readOnly?: boolean; deferrable?: (g: GateResult) => boolean;
}

interface StageResult<T> { out: AgentOutcome<T>; gates: GateResult[]; commit: string | null }

/** A static-check failure the developer can fix: its output was read, and its errors are not only in test files. */
const isOwnLint = (g: GateResult) => {
  const e = g.evidence as { tail?: string; testFilesOnly?: boolean } | undefined;
  return g.gate === 'lint' && !!e?.tail && !e.testFilesOnly;
};

export const lintTask = (lint: string, test = '') =>
  `\`${lint}\` fails on your change. Its output is in the review feedback. Fix only the errors in the files you may change, ` +
  `and don't change what the code does. Fix the code itself: don't turn a rule off. Run \`${lint}\`${test && ` and \`${test}\``} again to confirm.`;

const sumUsage = (a: AgentOutcome['usage'], b: AgentOutcome['usage']): AgentOutcome['usage'] =>
  ({ inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, costUsd: a.costUsd + b.costUsd, turns: a.turns + b.turns });

/** One stage = one fresh worktree = one agent = one contract (plus at most one trim/correction turn under it). */
async function stageOnce<T>(
  ctx: RunCtx,
  stageId: string,
  role: Role,
  slice: Slice | undefined,
  opts: StageOptions,
  after?: (dir: string, out: AgentOutcome<T>, stageId: string) => Promise<GateResult[]>,
): Promise<StageResult<T>> {
  const { deps } = ctx;
  ctx.signal.throwIfAborted();
  const dir = join(deps.config.home, 'work', ctx.runId, stageId);
  emit(ctx, 'stage.started', { stageId, role, sliceId: slice?.id ?? null, branch: opts.branch });
  await createWorktree(ctx.mirror, dir, opts.readOnly ? null : opts.branch, opts.baseRef);
  let commit: string | null = null;
  let gates: GateResult[] = [];
  let out: AgentOutcome<T> | undefined;
  let keepWorktree = false;
  try {
    if (ctx.repo.installCommand) {
      const inst = await runRepoCommand(deps.config, ctx.repo, 'install', ctx.repo.installCommand, {
        cwd: dir, timeoutMs: 600_000, onConnect: shadowConnections(shadowOf(ctx), { install: { stageId } }),
      });
      if (inst.code !== 0) throw new Error(`install failed: ${(inst.stderr || inst.stdout).slice(-300)}`);
    }
    const contract = contractFor(role, { config: deps.config, repo: repoFor(ctx, role), slice, testsOnly: ctx.kind === 'tests-only' });
    contract.budgets.maxChangedLines = ctx.plan.budgets.maxChangedLines;
    contract.budgets.maxFiles = ctx.plan.budgets.maxFiles;
    const changeFacts = changeFactsOf(ctx, stageId, role, contract, slice);
    out = await runAgent<T>(deps, {
      contract, stream: ctx.stream, stageId, trace: ctx.trace, task: opts.task, cwd: dir, repo: ctx.repo,
      artifacts: opts.artifacts as never, hints: { request: ctx.request, ...opts.hints }, issuedFor: { runId: ctx.runId, stageId, workId: ctx.workId },
      protectedPaths: protectedPathsFor(deps.config, ctx.repo), grants: ctx.plan.grants ?? [], signal: ctx.signal,
      track: ctx.plan.track, sliceId: slice?.id, testGlobs: changeFacts?.sets.tests,
    });
    ctx.limit = usageLimit(out.driverError ?? '');
    await checkSource(ctx, stageId, role);

    // Checks every gate against the worktree as it stands; run again after a trim turn.
    const check = async (o: AgentOutcome<T>) => {
      const d = await workingDiff(dir);
      const tripsBefore = o.monitor.trips.length;
      o.monitor.checkDiff(d);
      const decisions = changeFacts
        ? shadowChanges(shadowOf(ctx), { ...changeFacts, files: d.files.map((f) => f.path) }, o.monitor.trips.slice(tripsBefore), (t) => o.monitor.trip(t))
        : [];
      if (o.monitor.halted) throw new Halt(`tripwire: ${o.trips.map((t) => t.id).join(', ')}`);
      const gs: GateResult[] = [];
      if (contract.fs.write.length === 0 && d.files.length) {
        gs.push(gateEvent(ctx, stageId, role, { gate: 'scope', passed: false, detail: `read-only agent changed ${d.files.length} file(s)` }));
      }
      if (o.ok && after) for (const g of await after(dir, o, stageId)) gs.push(gateEvent(ctx, stageId, role, g));
      shadowGates(shadowOf(ctx), { stageId, role }, decisions, gs);
      const refused = refusedChanges(d.files.map((f) => f.path), decisions, gs);
      if (refused) gs.push(gateEvent(ctx, stageId, role, refused));
      return { diff: d, gates: gs };
    };
    let diff: Awaited<ReturnType<typeof workingDiff>>;
    ({ diff, gates } = await check(out));

    // An agent can't measure its own diff, so a stage a little over the line budget gets one turn to trim it.
    // A test engineer whose report names files it didn't write gets the fix in that same (single) turn.
    const { maxChangedLines: budget, maxFiles } = ctx.plan.budgets;
    const failing = gates.filter((g) => !g.passed && !opts.deferrable?.(g));
    // The gate's own count, which for a review fix includes the stage's earlier commits.
    const counted = Math.max(diff.changedLines, ...failing.map((g) => Number(/(\d+)\/\d+ lines/.exec(g.detail)?.[1] ?? 0)));
    const claim = role === 'test-engineer' ? failing.find(isReportClaim) : undefined;
    const lint = role === 'developer' ? failing.find(isOwnLint) : undefined;
    const trim = failing.some((g) => g.gate === 'diff-budget');
    if (out.ok && !opts.readOnly && failing.length && failing.every((g) => g.gate === 'diff-budget' || g === claim || g === lint)
      && counted <= budget * TRIM_LIMIT && diff.files.length <= maxFiles) {
      const before = { lines: counted, files: diff.files.length };
      const first = out;
      const wrong = claim ? claim.detail.slice(REPORT_CLAIM.length).split(',').map((f) => f.trim()).filter(Boolean) : [];
      const seen = repoFor(ctx, role);
      const task = [
        claim && reportTask(wrong, diff.files.map((f) => f.path)),
        lint && lintTask(seen.lintCommand!, seen.testCommand),
        trim && trimTask(counted, budget, seen.testCommand),
      ].filter(Boolean).join('\n\n');
      const lintTail = (lint?.evidence as { tail?: string } | undefined)?.tail;
      const artifacts = lint ? { ...opts.artifacts, 'review-feedback': [{ severity: 'major', message: lintTail }] } : opts.artifacts;
      out = await runAgent<T>(deps, {
        contract, stream: ctx.stream, stageId, trace: ctx.trace, task, cwd: dir, repo: ctx.repo,
        artifacts: artifacts as never, hints: { request: ctx.request, ...opts.hints, ...(trim ? { trim: true } : {}) },
        issuedFor: { runId: ctx.runId, stageId, workId: ctx.workId },
        protectedPaths: protectedPathsFor(deps.config, ctx.repo), grants: ctx.plan.grants ?? [], signal: ctx.signal,
        track: ctx.plan.track, sliceId: slice?.id, testGlobs: changeFacts?.sets.tests,
      });
      ctx.limit = usageLimit(out.driverError ?? '');
      out.usage = sumUsage(first.usage, out.usage);
      out.durationMs += first.durationMs;
      await checkSource(ctx, stageId, role);
      ({ diff, gates } = await check(out));
      const fixed = out.ok && gates.every((g) => g.passed || !!opts.deferrable?.(g));
      if (trim) emit(ctx, 'stage.trimmed', { stageId, role, before, after: { lines: diff.changedLines, files: diff.files.length }, passed: fixed });
      if (claim) emit(ctx, 'stage.corrected', { stageId, role, reason: 'report-claims-unwritten-files', passed: fixed });
      if (lint) emit(ctx, 'stage.corrected', { stageId, role, reason: 'lint', passed: fixed });
    }
    if (out.ok && out.output && slice) ctx.outputs.push({ role, slice: slice.id, output: out.output });
    // A deferrable failure (one a later stage repairs) still lets the stage commit; the caller handles it.
    const passed = out.ok && gates.every((g) => g.passed || !!opts.deferrable?.(g));
    if (passed && !opts.readOnly && diff.files.length) {
      const seq = deps.ledger.head.seq;
      commit = await commitStage(dir, `${role}: ${slice?.title ?? 'stage'}`, {
        'Factory-Run': ctx.runId, 'Factory-Stage': stageId, 'Factory-Role': role,
        'Factory-Contract': out.contract.contractId, 'Factory-Ledger-Seq': String(seq),
        'Factory-Principal': out.principal, 'Factory-Credential': out.credentialId,
        'Factory-Policy': deps.policies.hash,
      });
    }
    emit(ctx, passed ? 'stage.completed' : 'stage.failed', {
      stageId, role, sliceId: slice?.id ?? null, commit, error: passed ? null : out.error ?? gates.find((g) => !g.passed)?.detail ?? 'failed',
      usage: out.usage, durationMs: out.durationMs, diff: { files: diff.files.length, lines: diff.changedLines },
    });
    return { out, gates, commit };
  } catch (err) {
    const halted = err instanceof Halt || out?.monitor.halted;
    emit(ctx, 'stage.failed', { stageId, role, sliceId: slice?.id ?? null, error: String(err instanceof Error ? err.message : err), halted: !!halted });
    if (halted) {
      try {
        const q = quarantine(deps.config.home, dir, ctx.runId, stageId);
        emit(ctx, 'stage.quarantined', { stageId, role, path: q }, 'factory:tripwire');
      } catch (e) {
        // The worktree is now the only complete copy of the evidence, so it stays where it is.
        keepWorktree = true;
        emit(ctx, 'stage.quarantine-failed', { stageId, role, path: dir, error: String(e) }, 'factory:tripwire');
      }
      throw err instanceof Halt ? err : new Halt(String(err));
    }
    throw err;
  } finally {
    const reaped = await reapProcessesUnder(dir).catch(() => []);
    if (reaped.length) emit(ctx, 'stage.reaped', { stageId, role, pids: reaped.map((p) => p.pid) }, 'factory:tripwire');
    // Throwing here would replace the stage's own outcome: a halt would be recorded as a plain failure.
    if (!keepWorktree) await removeWorktree(ctx.mirror, dir).catch((e) => emit(ctx, 'stage.cleanup-failed', { stageId, role, path: dir, error: String(e) }));
  }
}

/** Sleep shorter than this doesn't cost a stage its time limit or its connection. */
const MIN_SLEEP_MS = 60_000;
const MAX_SLEEP_RESTARTS = 3;

/** A stage that the machine's sleep cut off starts again, once the machine stays awake; any other result stands. */
async function stage<T>(ctx: RunCtx, role: Role, slice: Slice | undefined, opts: StageOptions, after?: Parameters<typeof stageOnce<T>>[5]): Promise<StageResult<T>> {
  for (let restarts = 0; ; restarts++) {
    const from = Date.now();
    const stageId = newId(`st_${role.replace('-', '')}`);
    let result: StageResult<T> | undefined;
    let error: unknown;
    try {
      result = await stageOnce<T>(ctx, stageId, role, slice, opts, after);
    } catch (err) {
      error = err;
    }
    const cutOff = result ? !result.out.ok || result.gates.some((g) => !g.passed && /timed out/.test(g.detail)) : !(error instanceof Halt);
    const sleptMs = cutOff && !ctx.limit && !ctx.signal.aborted && restarts < MAX_SLEEP_RESTARTS ? ctx.deps.sleep.sleptSince(from) : 0;
    if (sleptMs < MIN_SLEEP_MS) {
      if (result) return result;
      throw error;
    }
    emit(ctx, 'stage.restarted', { stageId, role, sliceId: slice?.id ?? null, reason: 'sleep', sleptMs });
    await ctx.deps.sleep.settled(ctx.signal);
  }
}

/** A run's tripwires, without the time limits that sleep used up: those stages ran again. */
export function countTripwires(events: { type: string; payload: Record<string, unknown> }[]): number {
  const restarted = new Set(events.filter((e) => e.type === 'stage.restarted').map((e) => e.payload.stageId));
  return events.filter((e) => e.type === 'tripwire.tripped' && !(e.payload.id === 'budget-exceeded' && restarted.has(e.payload.stageId))).length;
}

async function runTests(ctx: RunCtx, dir: string) {
  return runRepoCommand(ctx.deps.config, ctx.repo, 'check', ctx.repo.testCommand!, { cwd: dir, timeoutMs: testRunTimeout(ctx.deps.config) });
}

/**
 * Run `fn` with `paths` temporarily put back to their state at HEAD (deleted if new), then restore
 * them exactly. Used for the tests-red control run: the suite must pass without the new tests.
 */
async function withoutChanges<T>(dir: string, paths: string[], fn: () => Promise<T>, ref = 'HEAD'): Promise<T> {
  // Without a HEAD every path looks "new" and would be deleted; refuse instead of guessing.
  const head = await exec('git', ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: dir, timeoutMs: 30_000 });
  if (head.code !== 0) throw new Error(`worktree ${dir} has no HEAD commit; its branch may have been deleted`);
  const saved = new Map<string, Buffer | null>();
  for (const p of paths) {
    const full = insideWorktree(dir, p);
    saved.set(p, existsSync(full) ? readFileSync(full) : null);
    const atHead = await exec('git', ['show', `${ref}:${p}`], { cwd: dir, timeoutMs: 30_000 });
    if (atHead.code === 0) writeFileSync(full, atHead.stdout);
    else rmSync(full, { force: true });
  }
  try {
    return await fn();
  } finally {
    for (const [p, content] of saved) {
      const full = insideWorktree(dir, p);
      if (content === null) rmSync(full, { force: true });
      else { mkdirSync(dirname(full), { recursive: true }); writeFileSync(full, content); }
    }
  }
}

// ── Spec drafting (Supervisor asks the Spec Writer) ───────────────────────────────

export async function draftSpec(deps: FactoryDeps, workId: string, manifest: EnvironmentManifest): Promise<Spec | undefined> {
  const w = loadWork(deps, workId);
  if (!w) throw new Error('unknown work');
  const repo = manifest.repos.find((r) => r.id === w.repoId) ?? manifest.repos[0];
  const mirror = await ensureMirror(deps.config.home, repo.id, repo.location, [manifest.permissions.branchPrefix]);
  const dir = join(deps.config.home, 'work', 'specs', newId('sp'));
  const base = await resolveRef(mirror, repo.defaultBranch ?? 'HEAD');
  await createWorktree(mirror, dir, null, base);
  const request = w.spec && !w.specAccepted ? `${w.request}\n\n---\n${LAST_DRAFT}\n\n${specToMarkdown(w.spec)}` : w.request;
  let out: AgentOutcome<Spec>;
  try {
    const files = await trackedFiles(dir);
    out = await runAgent<Spec>(deps, {
      contract: contractFor('spec-writer', { config: deps.config, repo }),
      stream: workStream(workId), stageId: newId('st_spec'), trace: { traceId: newTraceId(), spanId: newSpanId() }, cwd: dir,
      task: SPEC_WRITER_TASK + specTaskSuffix(w.kind),
      artifacts: { 'work-request': request, 'repo-map': repoMap(files) },
      hints: { request: w.request, title: w.title }, issuedFor: { workId },
    });
  } finally {
    await removeWorktree(mirror, dir);
  }
  if (out.ok && out.output) {
    const note = missingReferenceNote(missingReference(w.request, out.output), referenceLines(w.request).length);
    deps.ledger.append({ stream: workStream(workId), type: 'work.spec.drafted', actor: 'agent:spec-writer', payload: { spec: out.output } });
    deps.ledger.append({ stream: workStream(workId), type: 'work.message', actor: 'agent:supervisor', payload: { from: 'supervisor', kind: 'spec', text: `The Spec Writer drafted this. **Accept** it to continue, or reply with changes.\n\n${specToMarkdown(out.output)}${note}` } });
    return out.output;
  }
  deps.ledger.append({ stream: workStream(workId), type: 'work.message', actor: 'agent:supervisor', payload: { from: 'supervisor', text: `Spec drafting failed: ${out.error}` } });
  return undefined;
}

// ── The run ───────────────────────────────────────────────────────────────────────

export interface RunOutcome {
  status: 'completed' | 'halted' | 'failed';
  /** Set when the driver hit a usage limit: the work wasn't at fault and should run again after the reset. */
  usageLimit?: UsageLimit;
}

export interface RunHandle {
  runId: string;
  done: Promise<RunOutcome>;
  /** Aborts the run's agents and stops the pipeline; the caller records run.cancelled. */
  cancel: () => void;
}

/** What a resumed run carries over from the run it replaces (all read from the old run's ledger stream). */
export interface ResumeFrom {
  fromRunId: string;
  priorCostUsd: number;
  spec?: Spec;
  slices?: Slice[];
  design?: Design;
  completed: { sliceId: string; branch: string; head: string; testCorrection?: string[] }[];
  /** True when the original run recorded a human approval of its design. */
  designApproved?: boolean;
}

/** Human decisions a run waits on; each resolves to true (approved) or false (declined). */
export interface Approvals {
  awaitPr: (runId: string) => Promise<boolean>;
  awaitDesign: (runId: string) => Promise<boolean>;
}

const TESTS_ONLY_DESIGN_TASK = ' This work only adds tests for code that already works: `sourcePaths` lists the source files under test, which must not change, and `estimatedLines` counts lines of tests.';
const THREAT_MODEL_TASK =' Include a STRIDE threat model in `risks`: one entry per threat, each prefixed by its STRIDE category (for example `Tampering: ...`).';

export function resumeFrom(deps: FactoryDeps, fromRunId: string, priorCostUsd: number): ResumeFrom {
  const r: ResumeFrom = { fromRunId, priorCostUsd, completed: [] };
  for (const e of deps.ledger.stream(runStream(fromRunId))) {
    const p = e.payload as any;
    if (e.type === 'run.spec') r.spec = p.spec;
    else if (e.type === 'run.approved' && p.kind === 'design') r.designApproved = true;
    else if (e.type === 'run.slices') { r.slices = p.slices; r.design = p.design ?? undefined; }
    else if (e.type === 'slice.completed') r.completed.push(p);
    else if (e.type === 'run.failed' && typeof p.resumedFrom === 'string') return resumeFrom(deps, p.resumedFrom, p.priorCostUsd ?? priorCostUsd);
  }
  return r;
}

/** Completed slices from the old run whose branch still points at the recorded head in the mirror. */
async function reusableSlices(mirror: string, resume: ResumeFrom | undefined) {
  if (!resume?.slices) return [];
  const ok = await Promise.all(resume.completed.map((c) => resolveRef(mirror, c.branch).then((at) => at === c.head, () => false)));
  return resume.completed.filter((_, i) => ok[i]);
}

export function startRun(deps: FactoryDeps, workId: string, manifest: EnvironmentManifest, approvals: Approvals, resume?: ResumeFrom): RunHandle {
  const w = loadWork(deps, workId)!;
  const runId = newId('run');
  deps.ledger.append({ stream: workStream(workId), type: 'work.dispatched', actor: 'agent:supervisor', payload: { runId } });
  const abort = new AbortController();
  const done = executeRun(deps, runId, workId, manifest, approvals, abort.signal, resume).catch(async (err): Promise<RunOutcome> => {
    if (abort.signal.aborted) return { status: 'failed' };
    const limit = await offlineOrNull(deps);
    if (abort.signal.aborted) return { status: 'failed' };
    const held = limit ? { usageLimit: limit, ...(resume ? { resumedFrom: resume.fromRunId, priorCostUsd: resume.priorCostUsd } : {}) } : {};
    deps.ledger.append({ stream: runStream(runId), type: 'run.failed', actor: 'factory', payload: { error: String(err?.stack ?? err).slice(0, 2000), ...held } });
    deps.ledger.append({ stream: workStream(workId), type: 'work.finished', actor: 'factory', payload: { status: limit ? 'waiting-quota' : 'failed', runId } });
    return limit ? { status: 'failed', usageLimit: limit } : { status: 'failed' };
  });
  void w;
  return { runId, done, cancel: () => abort.abort() };
}

/**
 * Delete the work folders left by this work's runs that a factory restart cut off: a slice branch checked out in one of
 * them can't be checked out again. Folders of runs that ended any other way may be evidence, so they stay.
 */
async function removeLeftovers(ctx: RunCtx) {
  const runIds = loadWork(ctx.deps, ctx.workId)?.runIds ?? [];
  for (const fromRunId of runIds) {
    const root = join(ctx.deps.config.home, 'work', fromRunId);
    if (fromRunId === ctx.runId || !existsSync(root)) continue;
    const cutOff = ctx.deps.ledger.stream(runStream(fromRunId)).some((e) => e.type === 'run.abandoned' && (e.payload as { reason?: string }).reason === RESTART_REASON);
    const folders = cutOff ? readdirSync(root).filter((name) => !name.endsWith('.build')) : [];
    for (const name of folders) {
      await reapProcessesUnder(join(root, name)).catch(() => []);
      await removeWorktree(ctx.mirror, join(root, name));
    }
    if (folders.length) emit(ctx, 'run.leftovers-removed', { fromRunId, folders });
  }
}

async function executeRun(deps: FactoryDeps, runId: string, workId: string, manifest: EnvironmentManifest, approvals: Approvals, signal: AbortSignal, resume?: ResumeFrom): Promise<RunOutcome> {
  const w = loadWork(deps, workId)!;
  const repo = manifest.repos.find((r) => r.id === w.repoId) ?? manifest.repos[0];
  const plan = w.plan!;
  const mirror = await ensureMirror(deps.config.home, repo.id, repo.location, [manifest.permissions.branchPrefix]);
  const baseRef = await resolveRef(mirror, repo.defaultBranch ?? 'HEAD');
  const trace = { traceId: newTraceId(), spanId: newSpanId() };
  const ctx: RunCtx = { deps, runId, workId, stream: runStream(runId), trace, repo, manifest, mirror, baseRef, plan, request: w.request, sourcePrint: await sourceFingerprint(repo.location), signal, issue: w.issue, securityFindings: 0, outputs: [], acceptedPackages: w.acceptedPackages, kind: w.kind };
  const sandbox = await sandboxState(deps.config);
  emit(ctx, 'run.started', { workId, repoId: repo.id, track: plan.track, baseRef, traceId: trace.traceId, stages: plan.stages, budgets: plan.budgets, title: w.title, sandbox: sandbox.ok ? sandbox.kind : 'missing' });
  if (resume) emit(ctx, 'run.resumed', { fromRunId: resume.fromRunId, priorCostUsd: resume.priorCostUsd });

  let status: 'completed' | 'halted' | 'failed' = 'completed';
  let haltReason: string | undefined;
  let limit: UsageLimit | null = null;
  try {
    await removeLeftovers(ctx);
    const branchRoot = `${manifest.permissions.branchPrefix}${workId}`;
    const files = await treeFiles(mirror, baseRef);

    // 1. Spec (unless the user accepted one already)
    let spec = resume?.spec ?? (w.specAccepted ? w.spec : undefined);
    if (!spec) {
      const s = await stage<Spec>(ctx, 'spec-writer', undefined, {
        branch: `${branchRoot}/spec`, baseRef, readOnly: true,
        task: SPEC_WRITER_TASK + specTaskSuffix(w.kind),
        artifacts: { 'work-request': w.request, 'repo-map': repoMap(files), 'repo-profile': { defaultBranch: repo.defaultBranch, testCommand: repo.testCommand } }, hints: { title: w.title },
      });
      if (!s.out.ok || !s.out.output) throw new Error(`spec stage failed: ${s.out.error}`);
      spec = s.out.output;
      const missing = missingReference(w.request, spec).length;
      if (missing) emit(ctx, 'spec.reference.missing', { missing, total: referenceLines(w.request).length });
    }
    emit(ctx, 'run.spec', { spec });

    // 2. Design + slices (M+), otherwise one slice from the repo profile
    let design: Design | undefined;
    let slices: Slice[];
    const grants = plan.grants ?? [];
    const designGated = plan.stages.includes('architect') && trackAtLeast(plan.track, 'M') && trackAtLeast(plan.track, deps.config.pipeline.designApprovalFrom);
    if (resume?.slices) {
      slices = resume.slices;
      design = resume.design;
    } else if (plan.stages.includes('architect')) {
      const a = await stage<Design>(ctx, 'architect', undefined, {
        branch: `${branchRoot}/design`, baseRef, readOnly: true,
        task: `Design this change and slice it into at most ${plan.maxSlices} slice(s), each ≤ ${plan.budgets.maxChangedLines} changed lines of implementation (its tests get a separate budget of ${plan.budgets.maxChangedLines} lines; estimatedLines is implementation only).` +
          (grants.length ? ` A human granted this work item these paths beyond the source globs; slices may include them: ${grants.join(', ')}.` : '') +
          (designGated ? THREAT_MODEL_TASK : '') +
          (ctx.kind === 'tests-only' ? TESTS_ONLY_DESIGN_TASK : ''),
        artifacts: { spec, 'repo-map': repoMap(files), 'repo-profile': { defaultBranch: repo.defaultBranch, testCommand: repo.testCommand, sourceGlobs: repo.sourceGlobs, testGlobs: repo.testGlobs } },
        hints: { spec, sourceGlobs: repo.sourceGlobs, testGlobs: repo.testGlobs, grants },
      }, async (_dir, out) => {
        const d = out.output!;
        const over = d.slices.filter((s) => s.estimatedLines > plan.budgets.maxChangedLines);
        return [
          { gate: 'diff-budget', passed: over.length === 0 && d.slices.length <= plan.maxSlices, detail: `${d.slices.length}/${plan.maxSlices} slice(s); over budget: ${over.map((s) => s.id).join(', ') || 'none'}` },
          designPathsGate(d.slices, protectedPathsFor(deps.config, ctx.repo), grants, ctx.kind),
        ];
      });
      if (!a.out.ok || !a.out.output || a.gates.some((g) => !g.passed)) throw new Error(`design stage failed: ${a.out.error ?? a.gates.find((g) => !g.passed)?.detail}`);
      design = a.out.output;
      if (designGated && !design.risks.length) throw new Error('design stage failed: design has no threat model (risks is empty)');
      slices = design.slices;
    } else {
      slices = [{ id: 'S1', title: spec.title, acceptanceCriteria: spec.acceptanceCriteria.map((a) => a.id), sourcePaths: [...(repo.sourceGlobs ?? ['src/**']), ...grants], testPaths: repo.testGlobs ?? ['test/**'], estimatedLines: 0, dependsOn: [] }];
    }
    if (designGated && design && !resume?.designApproved) {
      emit(ctx, 'run.awaiting-approval', { kind: 'design', design });
      const approved = await approvals.awaitDesign(runId);
      emit(ctx, approved ? 'run.approved' : 'run.declined', { kind: 'design' }, 'user');
      if (!approved) throw new Error('design declined');
    }
    emit(ctx, 'run.slices', { slices, design: design ?? null });

    // 3. Slices in dependency waves, bounded parallelism
    const heads = new Map<string, string>();
    const reused = await reusableSlices(mirror, resume);
    for (const c of reused) {
      heads.set(c.sliceId, c.head);
      emit(ctx, 'slice.completed', { ...c, reused: true });
    }
    const remaining = slices.filter((s) => !heads.has(s.id));
    while (remaining.length) {
      const wave = remaining.filter((s) => s.dependsOn.every((d) => heads.has(d))).slice(0, deps.config.pipeline.maxParallelSlices);
      if (!wave.length) throw new Error('slice dependency cycle');
      const run = ctx.kind === 'tests-only' ? runTestsOnlySlice : runSlice;
      const results = await Promise.all(wave.map((s) => run(ctx, s, spec!, design, s.dependsOn.length ? heads.get(s.dependsOn.at(-1)!)! : baseRef, `${branchRoot}/${s.id.toLowerCase()}`)));
      wave.forEach((s, i) => { heads.set(s.id, results[i]); remaining.splice(remaining.indexOf(s), 1); });
    }

    // 4. Integration (deterministic): chain check, then push / PR only if allowed AND approved
    const chain = gateEvent(ctx, 'integrate', 'integrator', chainGate(deps.ledger.verifyChain(), policyEvents(deps.ledger, ctx.stream)));
    if (!chain.passed) throw new Halt('ledger integrity');
    const branches = slices.map((s) => `${branchRoot}/${s.id.toLowerCase()}`);
    const wantsRemote = manifest.permissions.push || manifest.permissions.openPr !== 'none';
    let prUrls: string[] = [];
    if (wantsRemote) {
      // Work from an issue opens its PR without the click: the merge policy decides whether a human reviews it.
      const fromIssue = !!ctx.issue;
      if (!fromIssue) emit(ctx, 'run.awaiting-approval', { kind: 'pr', branches });
      const approved = fromIssue || !deps.config.pipeline.prApproval ? true : await approvals.awaitPr(runId);
      emit(ctx, approved ? 'run.approved' : 'run.declined', { kind: 'pr', ...(fromIssue ? { by: 'issue-policy' } : {}) }, fromIssue ? 'factory' : 'user');
      if (approved) prUrls = await integrate(ctx, branches, spec, slices);
      if (fromIssue && prUrls.length) await maybeAutoMerge(ctx, prUrls, branches, slices.length, reused.length);
    }
    emit(ctx, 'run.integrated', { branches, mirror, pushed: wantsRemote && prUrls.length > 0, prUrls, fetchHint: `git fetch ${mirror} ${branches.map((b) => `${b}:${b}`).join(' ')}` });
    await fileRunFollowUps(ctx, prUrls[0]);
  } catch (err) {
    if (err instanceof Halt) {
      status = 'halted';
      haltReason = err.message;
      emit(ctx, 'run.halted', { reason: err.message, needsAcknowledgement: true }, 'factory:tripwire');
    } else {
      status = 'failed';
      haltReason = String(err instanceof Error ? err.message : err);
      limit = ctx.limit ?? null;
      if (!limit && !signal.aborted) limit = await offlineOrNull(deps);
      emit(ctx, 'run.failed', { error: haltReason, usageLimit: limit });
    }
  }
  if (signal.aborted) return { status: 'failed' };

  // 5. Audit, always, including failed and halted runs; but not on a usage limit, when the auditor can't run either.
  if (limit) {
    emit(ctx, 'audit.skipped', { reason: 'driver usage limit', resetAt: limit.resetAt });
  } else {
    try {
      await runAudit(deps, ctx.stream, runId, trace);
    } catch (err) {
      emit(ctx, 'audit.failed', { error: String(err) });
    }
  }
  emit(ctx, 'run.completed', { status, reason: haltReason ?? null });
  deps.ledger.append({ stream: workStream(workId), type: 'work.finished', actor: 'factory', payload: { status: limit ? 'waiting-quota' : status === 'completed' ? 'done' : status, runId } });
  return limit ? { status, usageLimit: limit } : { status };
}

/**
 * The implementation is green, but the repo's static check fails only in test files, which the developer may not edit.
 * The test engineer fixes those errors without changing what the tests check; the tests must stay green.
 */
async function repairTests(ctx: RunCtx, slice: Slice, branch: string, head: string, testGlobs: string[], failure: GateResult): Promise<string> {
  const { deps, plan } = ctx;
  const command = ctx.repo.lintCommand!;
  const seen = repoFor(ctx, 'test-engineer');
  const details = failure.evidence as { files: string[]; tail: string };
  emit(ctx, 'slice.test-repair', { sliceId: slice.id, files: details.files });
  const r = await stage<TestReport>(ctx, 'test-engineer', slice, {
    branch, baseRef: head,
    task: `The implementation for slice ${slice.id} is done and its tests pass, but \`${seen.lintCommand}\` fails in test files (${details.files.join(', ')}). Fix only those errors. Do not change what any test checks. Run \`${seen.lintCommand}\` and \`${seen.testCommand}\` to confirm both pass.${iterateAdvice(seen)} The shell runs only those commands; look at files with the Read, Grep and Glob tools.`,
    artifacts: { slice: { id: slice.id, title: slice.title }, 'repo-profile': { defaultBranch: ctx.repo.defaultBranch, testCommand: seen.testCommand, lintCommand: seen.lintCommand, testGlobs }, 'lint-errors': details.tail },
  }, async (dir) => {
    const diff = await workingDiff(dir);
    const run = await runTests(ctx, dir);
    const lint = await runRepoCommand(deps.config, ctx.repo, 'check', command, { cwd: dir, timeoutMs: testRunTimeout(deps.config) });
    return [scopeGate(diff, testGlobs), protectedPathsGate(diff, protectedPathsFor(deps.config, ctx.repo), plan.grants ?? []), testsOnlyGate(diff, testGlobs), testsGreenGate(run), lintGate(lint, command), diffBudgetGate(diff, plan.budgets.maxChangedLines, plan.budgets.maxFiles), secretScanGate(diff)];
  });
  if (!r.out.ok || r.gates.some((g) => !g.passed)) throw new Error(`slice ${slice.id}: test repair failed (${r.out.error ?? r.gates.find((g) => !g.passed)?.detail})`);
  return r.commit ?? head;
}

/** The slice's committed changes since `from` plus the worktree's uncommitted ones, limited to files `keep` accepts. */
async function sliceDiff(dir: string, from: string, keep: (path: string) => boolean) {
  const [range, work] = await Promise.all([rangeDiff(dir, from, 'HEAD'), workingDiff(dir)]);
  const all = [...range.files, ...work.files].filter((f) => keep(f.path));
  const files = [...new Map(all.map((f) => [f.path, f])).values()];
  return { ...work, files, changedLines: all.reduce((s, f) => s + f.added + f.removed, 0) };
}

/**
 * The review (or the developer's concerns) found problems in the slice's tests. The test engineer revises them,
 * with the findings as feedback; `intro` opens its task. The factory runs the suite and the static check afterwards;
 * their results only steer what follows: unless both pass, the developer runs next, whose gates deal with them as usual.
 */
async function reviseTests(ctx: RunCtx, slice: Slice, spec: Spec, branch: string, base: string, head: string, testGlobs: string[], findings: Review['findings'], intro: string): Promise<{ head: string; green: boolean; committed: boolean; notes: string[] }> {
  const { deps, plan } = ctx;
  const seen = repoFor(ctx, 'test-engineer');
  const keep = keepsExistingTests(spec.constraints ?? []);
  let green = false;
  const r = await stage<TestReport>(ctx, 'test-engineer', slice, {
    branch, baseRef: head,
    task: `${intro} Use \`${seen.testCommand}\` to run the tests.${iterateAdvice(seen)}${seen.lintCommand ? ` Run \`${seen.lintCommand}\` too: your test files must pass it.` : ''} The shell runs only ${seen.testFileCommand || seen.lintCommand ? 'those commands' : 'that command'}; look at files with the Read, Grep and Glob tools, not cat or ls.${keep ? ` ${KEEP_EXISTING_TESTS}` : ''}`,
    artifacts: {
      slice: { ...slice, acceptanceCriteria: spec.acceptanceCriteria.filter((a) => slice.acceptanceCriteria.includes(a.id)) }, spec: { title: spec.title, constraints: spec.constraints },
      'repo-profile': { defaultBranch: ctx.repo.defaultBranch, testCommand: seen.testCommand, testFileCommand: seen.testFileCommand, lintCommand: seen.lintCommand, testGlobs }, 'review-feedback': findings,
    },
  }, async (dir) => {
    const diff = await workingDiff(dir);
    const total = await sliceDiff(dir, base, (p) => matchAny(p, testGlobs));
    green = (await runTests(ctx, dir)).code === 0
      && (!ctx.repo.lintCommand || (await runRepoCommand(deps.config, ctx.repo, 'check', ctx.repo.lintCommand, { cwd: dir, timeoutMs: testRunTimeout(deps.config) })).code === 0);
    // Unlike the red stage, a revision may leave the tests as they are; the next review judges that.
    const testsOnly: GateResult = diff.files.length ? testsOnlyGate(diff, testGlobs) : { gate: 'tests-only', passed: true, detail: 'no test files changed' };
    return [scopeGate(diff, testGlobs), protectedPathsGate(diff, protectedPathsFor(deps.config, ctx.repo), plan.grants ?? []), testsOnly, secretScanGate(diff), diffBudgetGate(total, plan.budgets.maxChangedLines, plan.budgets.maxFiles)];
  });
  if (!r.out.ok || r.gates.some((g) => !g.passed)) throw new Error(`slice ${slice.id}: test revision failed (${r.out.error ?? r.gates.find((g) => !g.passed)?.detail})`);
  if (keep && r.commit) {
    // Diffed from `base`, so test lines added earlier in this slice count as new and may still change.
    const g = gateEvent(ctx, `slice-${slice.id}`, 'test-engineer', existingTestsGate((await diffFor(ctx, base, r.commit)).patch, testGlobs));
    if (!g.passed) throw new Error(`slice ${slice.id}: test revision failed (${g.detail})`);
  }
  return { head: r.commit ?? head, green, committed: !!r.commit, notes: r.out.output?.notes ?? [] };
}

async function runSlice(ctx: RunCtx, slice: Slice, spec: Spec, design: Design | undefined, base: string, branch: string): Promise<string> {
  const { deps, plan } = ctx;
  const acs = spec.acceptanceCriteria.filter((a) => slice.acceptanceCriteria.includes(a.id));
  const sliceView = { ...slice, acceptanceCriteria: acs };
  const designSlice = design ? { summary: design.summary, adr: design.adr, interfaces: design.interfaces, modules: design.modules.filter((m) => m.files.some((f) => slice.sourcePaths.some((g) => f === g || matchAny(f, [g])))) } : undefined;
  const contractT = contractFor('test-engineer', { config: deps.config, repo: ctx.repo, slice });
  const testGlobs = contractT.fs.write;
  const testRepo = repoFor(ctx, 'test-engineer');
  const devRepo = repoFor(ctx, 'developer');
  const devGlobs = contractFor('developer', { config: deps.config, repo: ctx.repo, slice }).fs.write.join(', ');
  const keep = keepsExistingTests(spec.constraints ?? []);
  emit(ctx, 'slice.started', { sliceId: slice.id, branch, base });

  // a. Tests first (red)
  let testFiles: string[] = [];
  const t = await stage<TestReport>(ctx, 'test-engineer', slice, {
    branch, baseRef: base,
    task: `Write failing tests for slice ${slice.id} that encode its acceptance criteria. Use \`${testRepo.testCommand}\` to confirm they fail.${iterateAdvice(testRepo)}${testRepo.lintCommand ? ` Run \`${testRepo.lintCommand}\` too: your test files must pass it apart from errors that only the missing implementation causes.` : ''} The shell runs only ${testRepo.testFileCommand ? 'those commands' : 'that command'} (pipes into grep/head/tail are fine); look at files with the Read, Grep and Glob tools, not cat or ls.${keep ? ` ${KEEP_EXISTING_TESTS}` : ''}`,
    artifacts: { slice: sliceView, spec: { title: spec.title, constraints: spec.constraints }, 'repo-profile': { defaultBranch: ctx.repo.defaultBranch, testCommand: testRepo.testCommand, testFileCommand: testRepo.testFileCommand, testGlobs } },
  }, async (dir, out) => {
    const diff = await workingDiff(dir);
    testFiles = diff.files.map((f) => f.path);
    const run = await runTests(ctx, dir);
    const control = await withoutChanges(dir, testFiles, () => runTests(ctx, dir));
    const red = testsRedGate(run, control, {
      cwd: dir, testFiles, testGlobs,
      claimedFiles: [...new Set((out.output?.testsAdded ?? []).map((t) => t.file))],
      implGlobs: contractFor('developer', { config: deps.config, repo: ctx.repo, slice }).fs.write,
    });
    return [scopeGate(diff, testGlobs), protectedPathsGate(diff, protectedPathsFor(deps.config, ctx.repo), ctx.plan.grants ?? []), testsOnlyGate(diff, testGlobs), ...(keep ? [existingTestsGate(diff.patch, testGlobs)] : []), diffBudgetGate(diff, plan.budgets.maxChangedLines, plan.budgets.maxFiles), secretScanGate(diff), red];
  });
  if (!t.out.ok || t.gates.some((g) => !g.passed) || !t.commit) throw new Error(`slice ${slice.id}: test stage failed (${t.out.error ?? t.gates.find((g) => !g.passed)?.detail ?? 'no commit'})`);
  let head = t.commit;
  // The tests passed their own diff budget at the test stage; the developer's budget covers the implementation only.
  const testCommit = t.commit;
  const hashTests = async (ref: string) => {
    const dir = join(deps.config.home, 'work', ctx.runId, `hash-${slice.id}-${ref.slice(0, 8)}`);
    await createWorktree(ctx.mirror, dir, null, ref);
    try { return await hashFiles(dir, testFiles); } finally { await removeWorktree(ctx.mirror, dir); }
  };
  let testHashes = await hashTests(head);
  // Static-check errors only in test files are the test engineer's to fix, once per slice.
  let testRepairUsed = false;
  const testLintFailure = (g: GateResult) => g.gate === 'lint' && !g.passed && (g.evidence as { testFilesOnly?: boolean } | undefined)?.testFilesOnly === true;

  // b/c. Implement (green) ⇄ review, bounded loops
  let feedback: Review['findings'] | undefined;
  let skipDeveloper = false;
  const blocking = (f: Review['findings'][number]) => f.severity === 'blocker' || f.severity === 'major';
  // A developer that fails only on the tests and objects to them gets the test engineer's check, once per slice.
  let objectionUsed = false;
  let testCorrection: { reported: string[]; answer: string[]; patch: string } | undefined;
  // What the reviewer sees besides the criteria: the developer's doubts, and what other slices take care of.
  let developerConcerns: string[] = [];
  const otherSlices = (design?.slices ?? []).filter((s) => s.id !== slice.id)
    .map((s) => ({ id: s.id, title: s.title, covers: spec.acceptanceCriteria.filter((a) => s.acceptanceCriteria.includes(a.id)).map((a) => a.scenario) }));
  for (let loop = 0; loop <= deps.config.pipeline.maxReviewLoops; loop++) {
    // Skipped once after a test revision that cleared every blocking finding with the suite and the static check green.
    if (!skipDeveloper) {
      let concerns: string[] = [];
      let testsFailed = false;
      const objectable = () => !objectionUsed && testsFailed && concerns.length > 0;
      const d = await stage<ChangeReport>(ctx, 'developer', slice, {
        branch, baseRef: head,
        task: `Make the failing tests for slice ${slice.id} pass with a minimal, clean change. Do not modify tests. Run \`${devRepo.testCommand}\`.${iterateAdvice(devRepo)}${devRepo.lintCommand ? ` Run \`${devRepo.lintCommand}\` too: your change must pass it.` : ''} The shell runs only ${devRepo.testFileCommand || devRepo.lintCommand ? 'those commands' : 'that command'} (pipes into grep/head/tail are fine); look at files with the Read, Grep and Glob tools, not cat or ls.`,
        artifacts: { slice: sliceView, spec: { title: spec.title, constraints: spec.constraints, nonGoals: spec.nonGoals }, design: designSlice, 'failing-tests': testFiles, 'review-feedback': feedback },
        deferrable: (g) => (testLintFailure(g) && (!testRepairUsed || objectable())) || (g.gate === 'tests-green' && objectable()),
      }, async (dir, out) => {
        concerns = out.output?.concerns ?? [];
        const diff = await workingDiff(dir);
        const after = await hashFiles(dir, testFiles);
        const run = await runTests(ctx, dir);
        testsFailed = run.code !== 0;
        const lint = ctx.repo.lintCommand ? await runRepoCommand(deps.config, ctx.repo, 'check', ctx.repo.lintCommand, { cwd: dir, timeoutMs: testRunTimeout(deps.config) }) : null;
        // Test files never count toward the developer's budget, including lines from a test revision.
        const total = await sliceDiff(dir, testCommit, (p) => !matchAny(p, testGlobs));
        return [
          scopeGate(diff, contractFor('developer', { config: deps.config, repo: ctx.repo, slice }).fs.write),
          protectedPathsGate(diff, protectedPathsFor(deps.config, ctx.repo), ctx.plan.grants ?? []),
          testsUnmodifiedGate(testHashes, after, diff, testGlobs),
          testsGreenGate(run),
          ...(lint ? [lintGate(lint, ctx.repo.lintCommand!, { tracked: await trackedFiles(dir), testGlobs })] : []),
          diffBudgetGate(total, plan.budgets.maxChangedLines, plan.budgets.maxFiles),
          secretScanGate(diff),
        ];
      });
      const failure = `slice ${slice.id}: developer stage failed (${d.out.error ?? d.gates.find((g) => !g.passed)?.detail}`;
      const failed = d.gates.filter((g) => !g.passed && !testLintFailure(g));
      const objecting = d.out.ok && objectable() && failed.length === 1 && failed[0].gate === 'tests-green';
      const deferred = !testRepairUsed && d.out.ok ? d.gates.filter(testLintFailure) : [];
      if (!objecting && (!d.out.ok || d.gates.some((g) => !g.passed && !deferred.includes(g)))) throw new Error(`${failure})`);
      head = d.commit ?? head;
      // Concerns about the tests get the test engineer's answer, which the reviewer sees in `testCorrection`.
      developerConcerns = objecting ? [] : concerns;
      await guardNewDependencies(ctx, slice, base, head);
      if (objecting) {
        objectionUsed = true;
        const findings = concerns.map((message) => ({ severity: 'major' as const, file: testFiles[0], message }));
        const rev = await reviseTests(ctx, slice, spec, branch, base, head, testGlobs, findings, [
          `The developer of slice ${slice.id} could not make every test pass and reported the concerns in the review feedback. They are claims, not facts, and some may not be about the tests. Check each one against the acceptance criteria and the code.`,
          `Change a test only if it is wrong: it contradicts the criteria or itself, expects a wrong value, can't work as written, or needs a change to a file outside ${devGlobs}, which is all the developer may change. A criterion can be wrong too, such as a sum that doesn't add up.`,
          'Correct such a test; remove a check only if nothing the developer may change can satisfy it. If the code is what is wrong, change nothing: a test is not wrong because it is hard to pass. Leave all other tests as they are.',
          'Answer each concern in `notes`, and say which checks you changed or removed and why.',
        ].join('\n'));
        testFiles = (await diffFor(ctx, base, rev.head)).files.map((f) => f.path).filter((p) => matchAny(p, testGlobs));
        const changed = rev.committed && testFiles.length > 0;
        emit(ctx, 'slice.test-objection', { sliceId: slice.id, concerns: concerns.length, changed, answer: rev.notes });
        if (!changed) throw new Error(`${failure}; the test engineer checked the developer's concerns and kept the tests)`);
        testCorrection = { reported: concerns, answer: rev.notes, patch: (await diffFor(ctx, head, rev.head)).patch };
        head = rev.head;
        testHashes = await hashTests(head);
        // Still red: the developer runs again on the corrected tests, without using up a review loop.
        if (!rev.green) { loop--; continue; }
      } else if (deferred.length) {
        testRepairUsed = true;
        head = await repairTests(ctx, slice, branch, head, testGlobs, deferred[0]);
        testHashes = await hashTests(head);
      }
    }
    skipDeveloper = false;

    const r = await stage<Review>(ctx, 'reviewer', slice, {
      branch, baseRef: head, readOnly: true,
      task: `Review the diff for slice ${slice.id} against its acceptance criteria and the design. ${REVIEW_GOALS_TASK}${testCorrection ? ` After the developer reported a problem with the tests, the test engineer changed them: see \`testCorrection\` in the slice. Judge that change yourself. If it drops or weakens a check that was right, that is a blocker in the test file. If it was right because a criterion has a mistake in it, or needs a change to a file outside ${devGlobs} that the developer may not make, report that criterion as a minor finding, not as a blocker.` : ''}`,
      artifacts: { diff: (await diffFor(ctx, base, head)).patch, slice: { ...sliceView, testCorrection, developerConcerns, otherSlices }, spec: { title: spec.title, goals: spec.goals, constraints: spec.constraints, nonGoals: spec.nonGoals }, design: designSlice },
    }, async (_dir, out) => [reviewGate(out.output!)]);
    if (!r.out.ok) throw new Error(`slice ${slice.id}: review stage failed (${r.out.error})`);
    if (r.gates.every((g) => g.passed)) { feedback = undefined; break; }
    feedback = r.out.output!.findings;
    emit(ctx, 'slice.review-loop', { sliceId: slice.id, loop: loop + 1, blocking: feedback.filter(blocking).length });
    if (loop === deps.config.pipeline.maxReviewLoops) throw new Error(`slice ${slice.id}: review not approved after ${loop + 1} loop(s)`);
    const testFindings = feedback.filter((f) => blocking(f) && matchAny(f.file, testGlobs));
    if (testFindings.length) {
      emit(ctx, 'slice.test-revision', { sliceId: slice.id, loop: loop + 1, findings: testFindings.length });
      const rev = await reviseTests(ctx, slice, spec, branch, base, head, testGlobs, feedback,
        `The review of slice ${slice.id} found problems in its tests. Fix the test findings in the review feedback, and add tests where they are missing. Do not weaken or remove any existing check.`);
      head = rev.head;
      testFiles = (await diffFor(ctx, base, head)).files.map((f) => f.path).filter((p) => matchAny(p, testGlobs));
      testHashes = await hashTests(head);
      skipDeveloper = rev.green && feedback.filter(blocking).every((f) => testFindings.includes(f));
    }
  }
  return finishSlice(ctx, slice, base, branch, head, testGlobs, testCorrection ? { testCorrection: testCorrection.answer } : {});
}

/** The end of every slice: security scan and stage, the PR-size gate, and slice.completed. */
async function finishSlice(ctx: RunCtx, slice: Slice, base: string, branch: string, head: string, testGlobs: string[], extra: Record<string, unknown>): Promise<string> {
  const { deps, plan } = ctx;
  // d. Security: deterministic scanners + security agent
  const prDiff = await diffFor(ctx, base, head);
  const depFindings = markAccepted(await checkDependencies(ctx.mirror, base, head, prDiff.files.map((f) => f.path), deps.npmRegistry), ctx.acceptedPackages);
  const det = [...secretScan(prDiff.patch), ...riskyCodeScan(prDiff.patch), ...depFindings];
  const surface = surfaceDelta(prDiff.patch);
  emit(ctx, 'security.scan', { sliceId: slice.id, findings: det, surface });
  ctx.securityFindings += countSecurityFindings(det, []);
  const s = await stage<SecurityReport>(ctx, 'security', slice, {
    branch, baseRef: head, readOnly: true,
    task: `Threat-model and security-review slice ${slice.id}. Validate the deterministic findings and the surface-area delta.`,
    artifacts: { diff: prDiff.patch, 'surface-delta': surface, 'scanner-findings': det, slice: { id: slice.id, title: slice.title } },
    hints: { surface },
  }, async (_dir, out) => [securityGate(out.output!, det)]);
  ctx.securityFindings += countSecurityFindings([], s.out.output?.findings ?? []);
  if (!s.out.ok || s.gates.some((g) => !g.passed)) throw new Error(`slice ${slice.id}: security gate failed (${s.out.error ?? s.gates.find((g) => !g.passed)?.detail})`);

  // e. Final PR-size gate on the whole slice branch: tests and implementation each get the line budget
  // (as at their own stages); files are counted for the PR as a whole.
  const budget = gateEvent(ctx, `slice-${slice.id}`, 'integrator', prBudgetGate(prDiff, testGlobs, plan.budgets.maxChangedLines, plan.budgets.maxFiles));
  if (!budget.passed) throw new Error(`slice ${slice.id}: PR over budget`);
  emit(ctx, 'slice.completed', { sliceId: slice.id, branch, head, files: prDiff.files, changedLines: prDiff.changedLines, ...extra });
  return head;
}

const TESTS_ONLY_TASK = (id: string) => [
  `The code for slice ${id} already works: write tests that encode its acceptance criteria and pass now.`,
  'The factory then plants small mistakes in the code, which your tests must catch.',
  'Do not remove or weaken any existing check. If the code does not meet a criterion, report that in `notes` instead of testing it wrongly.',
].join(' ');

/** The new tests, run against the worktree: one file at a time when each passes alone on the unchanged code, else the whole suite. */
async function newTestsRun(ctx: RunCtx, dir: string, files: string[], testGlobs: string[]) {
  const command = ctx.repo.testFileCommand;
  const runFile = (f: string) => runRepoCommand(ctx.deps.config, ctx.repo, 'check', command!.replace(FILE_SLOT, f), { cwd: dir, timeoutMs: testRunTimeout(ctx.deps.config) });
  let single = !!command && isFileCommand(command) && files.every((f) => isTestFileArg(f, testGlobs));
  for (const f of files) if (single && (await runFile(f)).code !== 0) single = false;
  if (!single) return () => runTests(ctx, dir);
  return async () => {
    for (const f of files) { const r = await runFile(f); if (r.code !== 0 || r.timedOut) return r; }
    return { code: 0, timedOut: false };
  };
}

/** Tests for code that already works: plan mistakes, write passing tests, plant the mistakes, review. No developer. */
async function runTestsOnlySlice(ctx: RunCtx, slice: Slice, spec: Spec, _design: Design | undefined, base: string, branch: string): Promise<string> {
  const { deps, plan } = ctx;
  const sliceView = { ...slice, acceptanceCriteria: spec.acceptanceCriteria.filter((a) => slice.acceptanceCriteria.includes(a.id)) };
  const testGlobs = contractFor('test-engineer', { config: deps.config, repo: ctx.repo, slice }).fs.write;
  const paths = { source: contractFor('developer', { config: deps.config, repo: ctx.repo, slice }).fs.write, tests: testGlobs };
  const seen = repoFor(ctx, 'test-engineer');
  const failed = (what: string, out: AgentOutcome<unknown>, gates: GateResult[]) =>
    new Error(`slice ${slice.id}: ${what} failed (${out.error ?? (gates.filter((g) => !g.passed).map((g) => g.detail).join('; ') || 'no commit')})`);
  emit(ctx, 'slice.started', { sliceId: slice.id, branch, base });

  // 1. Plan the mistakes (read-only)
  const p = await stage<MistakePlan>(ctx, 'mistake-planner', slice, {
    branch, baseRef: base, readOnly: true,
    task: `Plan small mistakes in the source code of slice ${slice.id} that tests of its acceptance criteria must catch.`,
    artifacts: { slice: sliceView, spec: { title: spec.title, constraints: spec.constraints }, 'repo-profile': { defaultBranch: ctx.repo.defaultBranch, sourceGlobs: paths.source, testGlobs } },
  }, async (dir, out) => {
    const all = out.output!.mistakes;
    return all.every((m) => refusal(dir, m, paths)) ? [mistakesCaughtGate([], all.length)] : [];
  });
  if (!p.out.ok || p.gates.some((g) => !g.passed)) throw failed('mistake plan', p.out, p.gates);
  const mistakes = p.out.output!.mistakes;

  let head = base;
  let feedback: Review['findings'] | undefined;
  for (let loop = 0; ; loop++) {
    const left = loop < deps.config.pipeline.maxReviewLoops;
    // 2. Tests that pass now, then the mistakes planted to see that they catch them
    let planted: { mistake: Mistake; outcome: string }[] = [];
    let notes: string[] = [];
    const t = await stage<TestReport>(ctx, 'test-engineer', slice, {
      branch, baseRef: head, deferrable: (g) => left && g.gate === 'mistakes-caught',
      task: `${TESTS_ONLY_TASK(slice.id)} Use \`${seen.testCommand}\` to run the tests.${iterateAdvice(seen)}${seen.lintCommand ? ` Run \`${seen.lintCommand}\` too: your test files must pass it.` : ''} The shell runs only ${seen.testFileCommand || seen.lintCommand ? 'those commands' : 'that command'}; look at files with the Read, Grep and Glob tools, not cat or ls.`,
      artifacts: { slice: sliceView, spec: { title: spec.title, constraints: spec.constraints }, 'repo-profile': { defaultBranch: ctx.repo.defaultBranch, testCommand: seen.testCommand, testFileCommand: seen.testFileCommand, lintCommand: seen.lintCommand, testGlobs }, 'review-feedback': feedback },
    }, async (dir, out) => {
      notes = out.output?.notes ?? [];
      const diff = await workingDiff(dir);
      const total = await sliceDiff(dir, base, (f) => matchAny(f, testGlobs));
      const lint = ctx.repo.lintCommand ? await runRepoCommand(deps.config, ctx.repo, 'check', ctx.repo.lintCommand, { cwd: dir, timeoutMs: testRunTimeout(deps.config) }) : null;
      const gates: GateResult[] = [
        scopeGate(diff, testGlobs), protectedPathsGate(diff, protectedPathsFor(deps.config, ctx.repo), plan.grants ?? []),
        loop && !diff.files.length ? { gate: 'tests-only', passed: true, detail: 'no test files changed' } : testsOnlyGate(diff, testGlobs),
        diffBudgetGate(total, plan.budgets.maxChangedLines, plan.budgets.maxFiles), secretScanGate(diff), testsGreenGate(await runTests(ctx, dir)),
        ...(lint ? [lintGate(lint, ctx.repo.lintCommand!)] : []),
      ];
      if (gates.some((g) => !g.passed)) return gates;
      const refused = mistakes.flatMap((m) => { const reason = refusal(dir, m, paths); return reason ? [{ file: m.file, reason }] : []; });
      const files = total.files.map((f) => f.path);
      const results = await tryMistakes(dir, mistakes.filter((m) => !refusal(dir, m, paths)), {
        withNew: await newTestsRun(ctx, dir, files, testGlobs),
        withoutNew: () => withoutChanges(dir, files, () => runTests(ctx, dir), base),
      }, 3);
      ctx.signal.throwIfAborted();
      if ((await workingDiff(dir)).patch !== diff.patch) throw new Error(`slice ${slice.id}: the worktree changed while mistakes were planted`);
      planted = results;
      emit(ctx, 'slice.mistakes', { sliceId: slice.id, outcomes: results.map((r) => ({ file: r.mistake.file, breaks: r.mistake.breaks, outcome: r.outcome })), refused });
      return [...gates, mistakesCaughtGate(results, refused.length)];
    });
    if (!t.out.ok || t.gates.some((g) => !g.passed && !(left && g.gate === 'mistakes-caught')) || (!loop && !t.commit)) throw failed('test stage', t.out, t.gates);
    head = t.commit ?? head;
    const missed = t.gates.find((g) => g.gate === 'mistakes-caught' && !g.passed);
    if (missed) {
      feedback = [{ severity: 'major', file: t.out.output?.testsAdded[0]?.file ?? testGlobs[0], message: missed.detail }];
      emit(ctx, 'slice.review-loop', { sliceId: slice.id, loop: loop + 1, blocking: 1 });
      continue;
    }

    // 3. Review, with the mistakes and their outcomes
    const r = await stage<Review>(ctx, 'reviewer', slice, {
      branch, baseRef: head, readOnly: true,
      task: `Review the tests for slice ${slice.id} against its acceptance criteria. \`mistakes\` in the slice lists the mistakes the factory planted and whether the tests caught each. A missed mistake that breaks a criterion is a major finding in the test file that describes the untested behaviour without quoting the mistake; one nobody could notice from outside is no finding. A removed or weakened check is a blocker.`,
      artifacts: { diff: (await diffFor(ctx, base, head)).patch, slice: { ...sliceView, mistakes: planted.map((m) => ({ ...m.mistake, outcome: m.outcome })), testNotes: notes }, spec: { title: spec.title, nonGoals: spec.nonGoals } },
    }, async (_dir, out) => [reviewGate(out.output!)]);
    if (!r.out.ok) throw new Error(`slice ${slice.id}: review stage failed (${r.out.error})`);
    if (r.gates.every((g) => g.passed)) break;
    feedback = r.out.output!.findings;
    emit(ctx, 'slice.review-loop', { sliceId: slice.id, loop: loop + 1, blocking: feedback.filter((f) => f.severity === 'blocker' || f.severity === 'major').length });
    if (!left) throw new Error(`slice ${slice.id}: review not approved after ${loop + 1} loop(s)`);
  }
  return finishSlice(ctx, slice, base, branch, head, testGlobs, {});
}

/**
 * Fails the slice when the developer's commit adds an npm dependency with a `high` finding, before any later stage
 * installs it. The gate detail and the error give only the count: finding text can quote a package or the registry.
 */
async function guardNewDependencies(ctx: RunCtx, slice: Slice, base: string, head: string): Promise<void> {
  const paths = (await diffFor(ctx, base, head)).files.map((f) => f.path);
  const findings = markAccepted(await checkDependencies(ctx.mirror, base, head, paths, ctx.deps.npmRegistry), ctx.acceptedPackages);
  const high = findings.filter((f) => f.severity === 'high');
  if (high.length === 0) return;
  emit(ctx, 'security.scan', { sliceId: slice.id, findings, surface: [] });
  ctx.securityFindings += countSecurityFindings(findings, []);
  const detail = `new dependencies have ${findings.length} finding(s), at least one high`;
  gateEvent(ctx, `slice-${slice.id}`, 'security', { gate: 'security-pass', passed: false, detail });
  emit(ctx, 'packages.refused', { sliceId: slice.id, findings: high.map((f) => f.message) });
  throw new Error(`slice ${slice.id}: dependency check failed (${detail})`);
}

async function diffFor(ctx: RunCtx, base: string, head: string) {
  return rangeDiff(ctx.mirror, base, head);
}

/**
 * How many security findings a slice adds to the run's count (which gates auto-merge). Every deterministic scanner
 * finding counts; security-agent findings count unless they are `info` (informational notes, not issues).
 */
export function countSecurityFindings(scannerFindings: SecurityFinding[], agentFindings: SecurityFinding[]): number {
  return scannerFindings.length + agentFindings.filter((f) => f.severity !== 'info').length;
}

/**
 * Which PRs to open, in what order, against which base. Dependencies come first. A dependent slice is cut from its
 * last dependency's head, so its PR targets that branch (when pushed) and shows only its own change.
 */
export function prPlan(slices: Pick<Slice, 'id' | 'dependsOn'>[], branches: string[], pushed: Set<string>, defaultBranch: string): { index: number; base: string; dep?: string; depBranch?: string }[] {
  const order: number[] = [];
  const visit = (i: number, seen: Set<number>) => {
    if (order.includes(i) || seen.has(i)) return;
    seen.add(i);
    for (const d of slices[i].dependsOn) { const j = slices.findIndex((x) => x.id === d); if (j >= 0) visit(j, seen); }
    order.push(i);
  };
  slices.forEach((_, i) => visit(i, new Set()));
  return order.filter((i) => pushed.has(branches[i])).map((i) => {
    const dep = slices[i].dependsOn.at(-1);
    const depBranch = dep ? branches[slices.findIndex((x) => x.id === dep)] : undefined;
    return { index: i, base: depBranch && pushed.has(depBranch) ? depBranch : defaultBranch, dep, depBranch };
  });
}

/** Paths and remotes that are the factory itself: its checkout and its origin. */
const FACTORY_ROOT = fileURLToPath(new URL('../..', import.meta.url));
async function isFactoryRepo(location: string): Promise<boolean> {
  if (sameRepo(location, FACTORY_ROOT)) return true;
  const origin = await exec('git', ['remote', 'get-url', 'origin'], { cwd: FACTORY_ROOT, timeoutMs: 10_000 });
  return origin.code === 0 && sameRepo(location, origin.stdout.trim());
}

/** Tell the issue about the PR once per prUrl, recorded on the work stream. Never fails the run. */
async function notifyIssue(ctx: RunCtx, prUrl: string | undefined, decision: MergeDecisionSummary) {
  const stream = workStream(ctx.workId);
  try {
    await commentOnIssueOnce({
      gh: (args) => exec('gh', args, { cwd: ctx.mirror, timeoutMs: 30_000 }), issue: ctx.issue, prUrl, decision,
      events: ctx.deps.ledger.stream(stream),
      emit: (type, payload) => { ctx.deps.ledger.append({ stream, type, actor: 'factory', payload }); },
    });
  } catch {
    // Commenting is best effort; a ledger failure here must not fail the run.
  }
}

/** Issue-driven work: merge the PR when the policy says it is low risk and CI passes, else leave it to a human. */
async function maybeAutoMerge(ctx: RunCtx, prUrls: string[], branches: string[], slices: number, reusedSlices: number) {
  const { deps } = ctx;
  const changedFiles = (await rangeDiff(ctx.mirror, ctx.baseRef, await resolveRef(ctx.mirror, branches.at(-1)!))).files.map((f) => f.path);
  const tripwires = countTripwires([...deps.ledger.stream(ctx.stream)]);
  const facts: MergeFacts = {
    issue: ctx.issue, track: ctx.plan.track, prRepo: githubRepo(ctx.repo.location), factoryRepo: await isFactoryRepo(ctx.repo.location),
    repoAllows: deps.config.autoMerge?.repos?.[ctx.repo.id] !== false, slices, reusedSlices, grants: ctx.plan.grants ?? [], changedFiles,
    criticalPaths: criticalPathsFor(deps.config, ctx.repo.id), protectedPaths: protectedPathsFor(deps.config, ctx.repo),
    tripwires, securityFindings: ctx.securityFindings, testCorrections: testCorrections(deps.ledger.stream(ctx.stream)).length,
    noBehaviourChange: ctx.kind === 'tests-only',
  };
  const decision = shadowMerge(shadowOf(ctx), prUrls[0], facts, mergeDecision(facts));
  emit(ctx, 'integration.merge-decision', { auto: decision.auto, reasons: decision.reasons, policies: decision.policies, prUrl: prUrls[0], facts }, 'factory:merge-policy');
  await notifyIssue(ctx, prUrls[0], decision);
  if (!decision.auto) return;
  const headSha = await resolveRef(ctx.mirror, branches[0]);
  emit(ctx, 'integration.awaiting-ci', { prUrl: prUrls[0], headSha });
  const r = await autoMerge(prUrls[0], {
    gh: (args) => exec('gh', args, { cwd: ctx.mirror, timeoutMs: 60_000 }), headSha, signal: ctx.signal,
    timeoutMs: deps.config.autoMerge.ciTimeoutMs, noChecksGraceMs: deps.config.autoMerge.noChecksGraceMs, pollMs: 20_000,
  });
  emit(ctx, r.merged ? 'integration.merged' : 'integration.merge-skipped', { prUrl: prUrls[0], headSha, detail: r.detail }, 'factory:merge-policy');
}

/** After integration: file the run's follow-ups as GitHub issues, unless the repo opted out or isn't on GitHub. */
async function fileRunFollowUps(ctx: RunCtx, prUrl?: string) {
  const repo = githubRepo(ctx.repo.location);
  if (!repo || ctx.deps.config.issues?.fileFollowUps?.[ctx.repo.id] === false) return;
  await fileFollowUps({
    gh: (args) => exec('gh', args, { cwd: ctx.mirror, timeoutMs: 30_000 }), repo, runId: ctx.runId, prUrl,
    followUps: collectFollowUps(ctx.outputs), emit: (type, payload) => emit(ctx, type, { ...payload }),
  });
}

async function integrate(ctx: RunCtx, branches: string[], spec: Spec, slices: Slice[]): Promise<string[]> {
  const { manifest } = ctx;
  const pushed = new Set<string>();
  for (const branch of branches) {
    const push = await pushBranch(ctx.mirror, branch);
    emit(ctx, 'integration.push', { branch, ok: push.code === 0, detail: (push.stderr || push.stdout).slice(-400) });
    if (push.code !== 0) throw new Error(`could not push ${branch}: ${(push.stderr || push.stdout).slice(-300)}. The finished code is on that branch in ${ctx.mirror}`);
    pushed.add(branch);
  }
  if (manifest.permissions.openPr === 'none') return [];

  const urlByBranch = new Map<string, string>();
  const corrections = testCorrections(ctx.deps.ledger.stream(ctx.stream));
  const closing = closingLines(ctx.request, ctx.issue, corrections.length ? 'Refs' : 'Closes');
  const notice = correctionNotice(corrections);
  for (const { index: i, base, dep, depBranch } of prPlan(slices, branches, pushed, ctx.repo.defaultBranch ?? 'main')) {
    const branch = branches[i];
    const stacked = base === depBranch ? `\n\n**Stacked on slice ${dep}** (\`${depBranch}\`${urlByBranch.has(depBranch) ? `, ${urlByBranch.get(depBranch)}` : ''}): merge that first.` : '';
    const body = `${notice ? `${notice}\n\n` : ''}${specToMarkdown(spec)}\n\n---\nSlice **${slices[i].id}**: ${slices[i].title}${stacked}\n\nProduced by the lightsOff dark factory. Run \`${ctx.runId}\`, ledger head \`${ctx.deps.ledger.head.hash.slice(0, 16)}\`, policy \`${ctx.deps.policies.hash.slice(0, 16)}\`.\n\n${stageFooter(ctx.deps.ledger.stream(ctx.stream), slices[i].id)}${closing.length ? `\n\n${closing.join('\n')}` : ''}`;
    const args = ['pr', 'create', '--head', branch, '--base', base, '--title', `${spec.title} (${slices[i].id})`, '--body', body];
    if (manifest.permissions.openPr === 'draft') args.push('--draft');
    const pr = await exec('gh', args, { cwd: ctx.mirror, timeoutMs: 60_000 });
    if (pr.code === 0) {
      const url = pr.stdout.trim().split('\n').pop() ?? '';
      emit(ctx, 'integration.pr', { branch, base, ok: true, url, detail: '' });
      urlByBranch.set(branch, url);
      continue;
    }
    const existing = await findExistingPr(ctx, branch, base);
    if (existing) {
      emit(ctx, 'integration.pr', { branch, base, ok: true, url: existing, detail: '', existing: true });
      urlByBranch.set(branch, existing);
      continue;
    }
    emit(ctx, 'integration.pr', { branch, base, ok: false, url: null, detail: pr.stderr.slice(-400) });
    if (await offlineOrNull(ctx.deps)) throw new Error(`could not open the pull request for ${branch}: ${pr.stderr.slice(-300)}`);
  }
  return branches.flatMap((b) => (urlByBranch.has(b) ? [urlByBranch.get(b)!] : []));
}

/** An open pull request for `branch` into `base` from this same repo; null when there is none or the lookup fails. */
async function findExistingPr(ctx: RunCtx, branch: string, base: string): Promise<string | null> {
  const res = await exec('gh', ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'url,baseRefName,isCrossRepository'], { cwd: ctx.mirror, timeoutMs: 60_000 });
  if (res.code !== 0) return null;
  try {
    const list: unknown = JSON.parse(res.stdout);
    if (!Array.isArray(list)) return null;
    const hit = list.find((p) => p?.isCrossRepository === false && p?.baseRefName === base && typeof p?.url === 'string');
    return hit ? hit.url : null;
  } catch {
    return null;
  }
}
