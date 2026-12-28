/**
 * Runs the benchmark (docs/BENCHMARK.md).
 *
 *   node benchmark/run.ts [--driver claude-code] [--jobs 2] [--max-usd 40] [--minutes 60] [--out file.json] [task id ...]
 *   node benchmark/run.ts --pretend      tests the benchmark with agents that know the answers; free
 *
 * Real runs cost money. Give the same --out file again to continue a round that stopped: finished tasks are kept, and
 * interrupted ones run again. Each task has a factory of its own in a temporary folder, which is kept.
 */
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { contractFor } from '../src/contracts/roles.ts';
import { DEFAULT_CONFIG, type DriverName, type FactoryConfig } from '../src/core/config.ts';
import { DriverRegistry } from '../src/drivers/registry.ts';
import { summarise, type Outcome } from '../src/benchmark/judge.ts';
import { runTask, type TaskRecord } from '../src/benchmark/round.ts';
import { agentRepo, openAgentSandbox, runRepoCommand } from '../src/sandbox/runs.ts';
import { installTools, mutate } from './mutate.ts';
import { PARTS, PretendDriver, type Part } from './pretend.ts';
import { addHiddenTests, copyRepo, loadTasks, REPOS, restoreTests, type Task } from './tasks.ts';

const ROOT = join(import.meta.dirname, '..');
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    driver: { type: 'string', default: 'claude-code' }, jobs: { type: 'string', default: '2' }, 'max-usd': { type: 'string', default: '40' },
    minutes: { type: 'string', default: '60' }, out: { type: 'string' }, pretend: { type: 'boolean', default: false },
    'one-in': { type: 'string' }, // used by this script itself: run one task in this folder
  },
});
const fail = (text: string): never => { console.error(text); process.exit(1); };
const number = (name: 'jobs' | 'max-usd' | 'minutes') => { const n = Number(values[name]); return n > 0 ? n : fail(`--${name} must be a number above 0`); };
const jobs = number('jobs');
const maxUsd = number('max-usd');
const timeoutMs = number('minutes') * 60_000;
const driver: DriverName = values.pretend ? 'mock' : values.driver === 'claude-code' || values.driver === 'copilot' ? values.driver : fail('--driver is claude-code or copilot');

const all = loadTasks();
const unknown = positionals.filter((id) => !all.some((t) => t.id === id));
if (unknown.length) fail(`no such task: ${unknown.join(', ')}`);
const tasks = all.filter((t) => !positionals.length || positionals.includes(t.id));

function prepare(task: Task, dir: string): string {
  const location = join(dir, task.repo);
  copyRepo(task.repo, location);
  const commitArgs = ['-c', 'user.name=benchmark', '-c', 'user.email=benchmark@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', `Start of ${task.repo}`];
  for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], commitArgs]) execFileSync('git', args, { cwd: location });
  return location;
}

const parts = Object.keys(PARTS) as Part[];
/** Mostly right answers, and each kind of trouble a few times. */
const partOf = (task: Task): Part => { const n = all.findIndex((t) => t.id === task.id); return n % 4 === 3 ? parts[1 + ((n - 3) / 4) % 4] : 'right'; };

function runOne(task: Task, dir: string): Promise<TaskRecord> {
  const location = prepare(task, dir);
  const { test, install, tests, hidden } = REPOS[task.repo];
  const one = task.repo === 'tally' ? 'node --test' : test;
  const original = readdirSync(join(location, tests)).map((f) => `${tests}/${f}`).join(' ');
  return runTask({
    id: task.id, title: task.title, request: task.request,
    repo: { name: task.repo, location, testCommand: test, installCommand: install },
    originalTests: `${one} ${original}`, hiddenTests: `${one} ${tests}/${hidden}`,
    addTests: (copy) => { restoreTests(task.repo, copy); addHiddenTests(task, copy); },
  }, {
    dir, driver, timeoutMs,
    driverOverrides: values.pretend ? { mock: new PretendDriver(task, partOf(task)) } : undefined,
    mutate: (copy, diff, c) => mutate(task.repo, copy, diff, c),
  });
}

if (values['one-in']) {
  await runOne(tasks[0], values['one-in']);
  process.exit(0);
}

const git = (...args: string[]) => execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' }).trim();
const commit = git('rev-parse', 'HEAD');
if (!values.pretend && git('status', '--porcelain', '--untracked-files=no')) fail('commit your changes first: a result has to name the version it is about');

/** What a round's file keeps of each task. The rest stays in the task's own folder: test output is long, and paths are nobody's business. */
type Kept = Omit<TaskRecord, 'home' | 'testOutput'>;
interface Round { commit: string; date: string; driver: string; driverVersion: string; platform: string; maxUsd: number; tasks: number; interruptedUsd: number; results: Kept[] }
const work = mkdtempSync(join(tmpdir(), 'benchmark-'));
const out = values.out ?? join(work, 'results.json');
const config: FactoryConfig = { ...structuredClone(DEFAULT_CONFIG), home: join(work, 'probe') };
const probe = await new DriverRegistry(config).get(driver).probe();
if (!probe.installed || !probe.authenticated) fail(`${driver}: ${probe.detail}`);
const round: Round = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : {
  commit, date: new Date().toISOString().slice(0, 10), driver, driverVersion: probe.version ?? '', platform: `${process.platform} ${process.arch}`, maxUsd, tasks: tasks.length, interruptedUsd: 0, results: [],
};
if (round.commit !== commit || round.driver !== driver) fail(`${out} is about ${round.driver} at ${round.commit.slice(0, 7)}. Start a new round, or go back to that version.`);
const cost = (records: Kept[]) => records.reduce((sum, r) => sum + r.costUsd, 0);
round.interruptedUsd += cost(round.results.filter((r) => r.outcome === 'interrupted'));
round.results = round.results.filter((r) => r.outcome !== 'interrupted');
const save = () => { writeFileSync(`${out}.new`, `${JSON.stringify(round, null, 2)}\n`); renameSync(`${out}.new`, out); };

/** Tries to read a hidden test and a starting repo's file the way an agent and the code it tests would. */
async function checkHidden(task: Task): Promise<void> {
  const cwd = join(work, 'visible');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'visible.txt'), 'visible');
  const repo = { id: task.repo, name: task.repo, location: cwd, testCommand: 'true', sourceGlobs: ['src/**'], testGlobs: ['test/**'] };
  const contract = { ...contractFor('reviewer', { config, repo: agentRepo(repo) }), shell: [] };
  const sandbox = await openAgentSandbox(config, new DriverRegistry(config).get(driver === 'mock' ? 'claude-code' : driver), { contract, cwd, env: { ...process.env }, commandTimeoutMs: 10_000 });
  try {
    for (const [file, readable] of [[join(cwd, 'visible.txt'), true], [join(task.dir, REPOS[task.repo].hidden), false], [join(task.dir, 'solution.patch'), false]] as const) {
      const agent = await sandbox.exec('/bin/cat', [file], { cwd, env: sandbox.env, timeoutMs: 10_000, maxOutputBytes: 100_000 });
      const tests = await runRepoCommand(config, repo, 'check', `cat '${file}'`, { cwd });
      if ((agent.code === 0) !== readable || (tests.code === 0) !== readable) fail(`${relative(ROOT, file)} should ${readable ? '' : 'not '}be readable in the sandbox. Agent: ${agent.code}, tests: ${tests.code}. No task was run.`);
    }
  } finally { sandbox.close(); }
}

/**
 * Each task gets a process of its own. After a usage limit or a lost connection a factory goes on by itself once it can.
 * The verdict is known by then, so its process has to end, or it would spend money that nobody counts.
 */
async function play(task: Task): Promise<Kept> {
  const dir = mkdtempSync(join(work, `${task.id}-`));
  const args = [import.meta.filename, '--one-in', dir, '--driver', values.driver, '--minutes', values.minutes, ...(values.pretend ? ['--pretend'] : []), task.id];
  await promisify(execFile)(process.execPath, args, { maxBuffer: 50_000_000 });
  const { home, testOutput, ...kept } = JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')) as TaskRecord;
  return { ...kept, mutationError: kept.mutationError?.slice(0, 2000) ?? null };
}

installTools();
await checkHidden(tasks[0]);
await checkHidden(tasks.at(-1)!);
save();
console.log(`${tasks.length} tasks, ${driver} ${round.driverVersion}, lightsOff ${commit.slice(0, 7)}. Hidden tests can't be read.
Results: ${out}
Each task's factory, code and test output: ${work}`);

const queue = tasks.filter((t) => !round.results.some((r) => r.task === t.id));
const errors: string[] = [];
let stop = '';
const spent = () => round.interruptedUsd + cost(round.results);
await Promise.all(Array.from({ length: jobs }, async () => {
  while (!stop && queue.length) {
    const task = queue.shift()!;
    try {
      const r = await play(task);
      round.results.push(r);
      save();
      console.log(`${r.outcome.padEnd(15)} ${task.id.padEnd(22)} $${r.costUsd.toFixed(2)} ${r.minutes.toFixed(1)} min ${r.mutants ? `faults ${r.mutants.caught}/${r.mutants.total}` : r.mutationError ? 'faults not measured' : ''} ${r.detail.split('\n')[0]}`);
      if (r.outcome === 'interrupted' && !values.pretend) stop = r.detail;
      if (spent() >= maxUsd) stop = `$${spent().toFixed(2)} spent, and the limit is $${maxUsd}`;
    } catch (err) {
      // The benchmark broke, not the factory: that says nothing about the task, and what it spent is unknown.
      if (!values.pretend) stop = `the benchmark broke at ${task.id}`;
      errors.push(`${task.id}: ${(err as Error).message}`);
      console.error(`error           ${errors.at(-1)}`);
    }
  }
}));
round.results.sort((a, b) => (a.task < b.task ? -1 : 1));
save();

const s = summarise(round.results);
const say = (value: number | null, unit = '') => (value === null ? 'not measured' : `${unit === '$' ? '$' : ''}${unit === '$' || unit === ' min' ? value.toFixed(2) : value}${unit === '$' ? '' : unit}`);
console.log(`
Passed          ${s.passed} of ${s.judged} (${say(s.yieldPercent, '%')}; the true rate is probably between ${s.range.low}% and ${s.range.high}%)
False "done"    ${s.falseDone}
Failed          ${s.failed}
Needed a person ${s.neededAPerson}
Interrupted     ${s.interrupted}
Faults caught   ${Object.entries(s.mutationPercent).map(([repo, p]) => `${repo} ${say(p, '%')}`).join(', ')}
False alarms    ${s.falseAlarmsPerRun === null ? 'not measured' : s.falseAlarmsPerRun.toFixed(2)} per run
Per passed task ${say(s.costPerPass, '$')}, ${say(s.minutesPerPass, ' min')}
Traceable       ${say(s.traceablePercent, '%')}
Spent           $${spent().toFixed(2)}`);
const unmeasured = round.results.filter((r) => r.mutationError);
if (unmeasured.length) console.log(`\nFaults could not be measured for ${unmeasured.map((r) => r.task).join(', ')}. The reason is in the results, as mutationError.`);
if (stop) console.log(`\nStopped early: ${stop}. Not run: ${queue.map((t) => t.id).join(', ') || 'none'}. To continue, give --out ${out}`);

let bad = errors.length > 0;
if (values.pretend) {
  for (const r of round.results) {
    const expected: Outcome = PARTS[partOf(all.find((t) => t.id === r.task)!)];
    if (r.outcome !== expected) { bad = true; console.error(`${r.task}: should be ${expected}, not ${r.outcome}. ${r.detail}`); }
  }
  if (unmeasured.length) { bad = true; console.error('Every finished pretend task should have been measured.'); }
  if (!bad) console.log('\nEvery pretend agent got the verdict it deserved.');
}
process.exit(bad ? 1 : 0);
