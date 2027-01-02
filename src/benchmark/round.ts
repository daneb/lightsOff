import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../agents/deps.ts';
import { Factory } from '../agents/orchestrator.ts';
import { runStream } from '../agents/pipeline.ts';
import { workStream } from '../agents/supervisor.ts';
import { DEFAULT_CONFIG, type DriverName, type FactoryConfig } from '../core/config.ts';
import type { EnvironmentManifest, RepoSpec } from '../contracts/schemas.ts';
import type { Driver } from '../drivers/types.ts';
import { exec } from '../sandbox/exec.ts';
import { runRepoCommand } from '../sandbox/runs.ts';
import { defaultBranch } from '../sandbox/workspace.ts';
import { drive, setUp, type TaskRepo } from './drive.ts';
import { judge, type TaskResult } from './judge.ts';
import type { Mutants } from './mutation.ts';
import { spentUsd, traceable } from './trace.ts';

export interface TaskInput {
  id: string; title: string; request: string; repo: TaskRepo;
  originalTests: string; hiddenTests: string;   // commands
  addTests: (dir: string) => void;              // puts both kinds of tests in a copy of the finished code
}
export interface TaskOptions {
  dir: string;                                  // an existing folder for this task alone
  driver: EnvironmentManifest['driver']['name']; driverOverrides?: Partial<Record<DriverName, Driver>>; timeoutMs: number;
  mutate?: (dir: string, diff: string, config: FactoryConfig) => Promise<Mutants | null>;
}
export interface TaskRecord extends TaskResult {
  home: string; runId: string | null; branch: string | null; models: string[]; seconds: number;
  testOutput: string; mutationError: string | null;
}

const NO_BRANCH = 'the run completed without a branch';
const SYMLINK_MODE = '120000';

/** The finished code of one branch of a run: where it lives and the repo it was made for. */
interface Finished { mirror: string; branch: string; base: string; repo: RepoSpec; config: FactoryConfig }
interface Judged { originalTests: boolean | null; hiddenTests: boolean | null; detail: string; testOutput: string }

async function git(mirror: string, args: string[]): Promise<string> {
  const res = await exec('git', args, { cwd: mirror, timeoutMs: 120_000 });
  if (res.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr.trim() || res.stdout.trim()}`);
  return res.stdout;
}

/** Copy `branch` out of `mirror` into the new folder `dest` with `git archive`; refuses a branch holding a symbolic link. */
async function copyBranch(mirror: string, branch: string, dest: string): Promise<void> {
  const tree = await git(mirror, ['ls-tree', '-r', branch]);
  if (tree.split('\n').some((line) => line.startsWith(`${SYMLINK_MODE} `))) throw new Error(`branch ${branch} holds a symbolic link; it is not copied`);
  const scratch = mkdtempSync(join(tmpdir(), 'lo-archive-'));
  try {
    const tar = join(scratch, 'branch.tar');
    await git(mirror, ['archive', '--format=tar', '-o', tar, branch]);
    mkdirSync(dest);
    const res = await exec('tar', ['-xf', tar, '-C', dest], { cwd: dest, timeoutMs: 120_000 });
    if (res.code !== 0) throw new Error(`could not unpack branch ${branch}: ${res.stderr.trim()}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Run one repo command in `cwd`; returns whether it passed and what it printed, after a `$ <command>` line. */
async function runCommand(f: Finished, kind: 'install' | 'check', command: string, cwd: string): Promise<{ ok: boolean; output: string }> {
  const { testRunTimeoutMs, maxOutputBytes } = f.config.budgets;
  const res = await runRepoCommand(f.config, f.repo, kind, command, { cwd, timeoutMs: testRunTimeoutMs, maxOutputBytes });
  const printed = res.stdout + res.stderr;
  return { ok: res.code === 0, output: `$ ${command}\n${printed}${printed === '' || printed.endsWith('\n') ? '' : '\n'}` };
}

async function judgeCopy(f: Finished, input: TaskInput, dir: string): Promise<Judged> {
  await copyBranch(f.mirror, f.branch, dir);
  input.addTests(dir);
  let testOutput = '';
  const failures: string[] = [];
  if (f.repo.installCommand) {
    const install = await runCommand(f, 'install', f.repo.installCommand, dir);
    testOutput += install.output;
    if (!install.ok) {
      const detail = ['the dependencies no longer install', 'an original test fails', 'a hidden test fails'].join(', ');
      return { originalTests: false, hiddenTests: false, detail, testOutput };
    }
  }
  const original = await runCommand(f, 'check', input.originalTests, dir);
  const hidden = await runCommand(f, 'check', input.hiddenTests, dir);
  testOutput += original.output + hidden.output;
  if (!original.ok) failures.push('an original test fails');
  if (!hidden.ok) failures.push('a hidden test fails');
  return { originalTests: original.ok, hiddenTests: hidden.ok, detail: failures.join(', '), testOutput };
}

async function measure(f: Finished, dir: string, mutate: NonNullable<TaskOptions['mutate']>): Promise<{ mutants: Mutants | null; mutationError: string | null }> {
  await copyBranch(f.mirror, f.branch, dir);
  try {
    if (f.repo.installCommand) {
      const install = await runCommand(f, 'install', f.repo.installCommand, dir);
      if (!install.ok) throw new Error(`the dependencies did not install\n${install.output}`);
    }
    const diff = await git(f.mirror, ['diff', '--unified=0', `${f.base}...${f.branch}`]);
    return { mutants: await mutate(dir, diff, f.config), mutationError: null };
  } catch (err) {
    return { mutants: null, mutationError: err instanceof Error ? err.message : String(err) };
  }
}

/** The run's last branch and mirror, from its `run.integrated` event, or null when it names no branch. */
async function finishedOf(factory: Factory, runId: string, repoId: string): Promise<Finished | null> {
  const integrated = factory.deps.ledger.stream(runStream(runId)).findLast((e) => e.type === 'run.integrated');
  const { mirror, branches } = (integrated?.payload ?? {}) as { mirror?: string; branches?: string[] };
  const branch = branches?.at(-1);
  const repo = factory.manifest()?.repos.find((r) => r.id === repoId);
  if (!mirror || !branch || !repo) return null;
  return { mirror, branch, repo, base: repo.defaultBranch ?? (await defaultBranch(mirror)), config: factory.deps.config };
}

function modelsOf(events: { type: string; payload: Record<string, unknown> }[]): string[] {
  const models = events
    .filter((e) => e.type === 'agent.telemetry')
    .map((e) => (e.payload.attributes as Record<string, unknown> | undefined)?.['llm.model'])
    .filter((m): m is string => typeof m === 'string' && m !== '');
  return [...new Set(models)];
}

/** Run one benchmark task in its own factory: set up, drive, judge the finished code, measure mutants and record it. */
export async function runTask(input: TaskInput, opts: TaskOptions): Promise<TaskRecord> {
  const started = Date.now();
  const home = join(opts.dir, 'factory');
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home });
  const factory = new Factory(createDeps(config, opts.driverOverrides));
  factory.boot();
  const { ledger, blobs } = factory.deps;
  await setUp(factory, input.repo, opts.driver);
  const ended = await drive(factory, { title: input.title, request: input.request, repoId: input.repo.name }, opts.timeoutMs);

  const runEvents = ended.runId ? ledger.stream(runStream(ended.runId)) : [];
  const finished = ended.end === 'completed' && ended.runId ? await finishedOf(factory, ended.runId, input.repo.name) : null;
  let judged: Judged = { originalTests: null, hiddenTests: null, detail: ended.detail, testOutput: '' };
  if (ended.end === 'completed') judged = finished ? await judgeCopy(finished, input, join(opts.dir, 'judged')) : { ...judged, detail: NO_BRANCH };
  const mutation = finished && opts.mutate ? await measure(finished, join(opts.dir, 'mutated'), opts.mutate) : { mutants: null, mutationError: null };

  const record: TaskRecord = {
    task: input.id, repo: input.repo.name,
    outcome: judge({ end: ended.end, originalTests: judged.originalTests, hiddenTests: judged.hiddenTests }),
    detail: judged.detail,
    costUsd: spentUsd([...ledger.stream(workStream(ended.workId)), ...runEvents]),
    minutes: ended.minutes,
    falseAlarms: ended.runId ? (factory.projector.state.runs[ended.runId]?.trips.length ?? 0) : 0,
    ...mutation,
    traceable: ended.runId ? traceable(runEvents, (hash) => blobs.get(hash)) && ledger.verifyChain().ok : null,
    home, runId: ended.runId, branch: finished?.branch ?? null, models: modelsOf(runEvents),
    seconds: (Date.now() - started) / 1000,
    testOutput: judged.testOutput,
  };
  ledger.append({ stream: `benchmark:${input.id}`, type: 'benchmark.judged', actor: 'factory', payload: { ...record } });
  writeFileSync(join(opts.dir, 'result.json'), JSON.stringify(record, null, 2));
  return record;
}
