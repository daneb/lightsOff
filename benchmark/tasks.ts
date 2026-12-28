/** The benchmark's tasks (docs/BENCHMARK.md), and what the checks and the runner both need to do with them. */
import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const ROOT = import.meta.dirname;

export type RepoName = 'tally' | 'stockroom';

/** A plausible mistake: the correct solution with one piece of text replaced. */
export interface WrongSolution { name: string; file: string; from: string; to: string }

export interface Task {
  id: string;
  title: string;
  repo: RepoName;
  /** How much work it takes, by our own judgement. lightsOff sizes them all as XS or S. */
  effort: 'small' | 'larger';
  kind: 'bug' | 'feature';
  wrong: WrongSolution[];
  /** What the factory is given, with the title. */
  request: string;
  /** Folder with the hidden tests and the solutions. Nothing in it may reach a repo before its run has ended. */
  dir: string;
}

/** How each repo's tests run. `hidden` is the file name the hidden tests get in the repo's test folder. */
export const REPOS: Record<RepoName, { install?: string; test: string; tests: string; hidden: string }> = {
  tally: { test: 'npm test', tests: 'test', hidden: 'hidden.test.js' },
  stockroom: { install: 'uv sync --locked', test: '.venv/bin/python -m pytest -q', tests: 'tests', hidden: 'test_hidden.py' },
};

export function loadTasks(): Task[] {
  return readdirSync(join(ROOT, 'tasks')).sort().map((id) => {
    const dir = join(ROOT, 'tasks', id);
    return { id, dir, ...JSON.parse(readFileSync(join(dir, 'task.json'), 'utf8')), request: readFileSync(join(dir, 'request.md'), 'utf8') };
  });
}

/** Files that installing or testing leaves behind. They are not part of the starting repo. */
const LEFTOVERS = new Set(['.venv', '.pytest_cache', '__pycache__', 'node_modules']);

/** Writes the starting files of a repo to a new folder, and nothing else. */
export function copyRepo(repo: RepoName, dest: string): void {
  cpSync(join(ROOT, 'repos', repo), dest, { recursive: true, filter: (path) => !LEFTOVERS.has(basename(path)) });
}

export function addHiddenTests(task: Task, dest: string): void {
  const { tests, hidden } = REPOS[task.repo];
  copyFileSync(join(task.dir, hidden), join(dest, tests, hidden));
}

/** Puts the tests the repo started with back in their original form. */
export function restoreTests(repo: RepoName, dest: string): void {
  const { tests } = REPOS[repo];
  const from = join(ROOT, 'repos', repo, tests);
  cpSync(from, join(dest, tests), { recursive: true, force: true, filter: (path) => !LEFTOVERS.has(basename(path)) });
}

export function applySolution(task: Task, dest: string): void {
  execFileSync('git', ['apply', join(task.dir, 'solution.patch')], { cwd: dest, env: { ...process.env, GIT_CEILING_DIRECTORIES: join(dest, '..') } });
}

export function applyWrong(task: Task, wrong: WrongSolution, dest: string): void {
  applySolution(task, dest);
  const file = join(dest, wrong.file);
  const parts = readFileSync(file, 'utf8').split(wrong.from);
  if (parts.length !== 2) throw new Error(`${task.id}: "${wrong.name}" must match the solution exactly once, not ${parts.length - 1} times`);
  writeFileSync(file, parts.join(wrong.to));
}

/** Runs a command outside any sandbox. For this repo's own code only, never for what agents wrote. */
export function run(command: string, cwd: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((done) => {
    execFile('/bin/sh', ['-c', command], { cwd, timeout: 60_000, env: { ...process.env, NO_COLOR: '1', PYTHONDONTWRITEBYTECODE: '1' } },
      (err, stdout, stderr) => done({ ok: !err, output: stdout + stderr }));
  });
}
