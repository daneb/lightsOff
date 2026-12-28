/**
 * Checks that the benchmark's tasks are fair, without any agent:
 *
 *   node benchmark/check.ts [task id ...]
 *
 * For each task: the starting repo passes its own tests and fails the hidden ones, the correct solution passes both,
 * every wrong solution fails the hidden ones, every hidden test quotes the sentence of the request it comes from, and
 * lightsOff finds the request clear and sizes it as XS or S.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { complexityScore, scopeRubric } from '../src/agents/supervisor.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { REPOS, addHiddenTests, applySolution, applyWrong, copyRepo, loadTasks, run, type RepoName, type Task } from './tasks.ts';

const wanted = process.argv.slice(2);
const tasks = loadTasks().filter((t) => !wanted.length || wanted.includes(t.id));
if (!tasks.length) throw new Error('no such task');

const base = mkdtempSync(join(tmpdir(), 'benchmark-check-'));
const problems: string[] = [];
const jobs: (() => Promise<void>)[] = [];

/** One install per repo, shared by all copies of it. */
const installed = Object.fromEntries(await Promise.all([...new Set(tasks.map((t) => t.repo))].map(async (repo) => {
  const dir = join(base, repo);
  copyRepo(repo, dir);
  const { install } = REPOS[repo];
  const r = install ? await run(install, dir) : { ok: true, output: '' };
  if (!r.ok) throw new Error(`${repo}: ${install} failed\n${r.output}`);
  const files = (await run('git init -q && git add -A && git ls-files', dir)).output.split('\n').filter(Boolean);
  return [repo, { dir, files }];
}))) as Record<RepoName, { dir: string; files: string[] }>;

let copies = 0;
async function variant(task: Task, change: (dir: string) => void): Promise<{ own: boolean; hidden: boolean; output: string }> {
  const { test, tests, hidden } = REPOS[task.repo];
  const dir = join(base, `${task.id}-${copies++}`);
  mkdirSync(dir);
  copyRepo(task.repo, dir);
  if (REPOS[task.repo].install) symlinkSync(join(installed[task.repo].dir, '.venv'), join(dir, '.venv'));
  change(dir);
  const own = await run(test, dir);
  addHiddenTests(task, dir);
  const file = join(tests, hidden);
  const secret = await run(task.repo === 'tally' ? `node --test ${file}` : `${test} ${file}`, dir);
  rmSync(dir, { recursive: true });
  return { own: own.ok, hidden: secret.ok, output: own.output + secret.output };
}

const squash = (s: string) => s.replace(/\s+/g, ' ');

/** Each hidden test needs a comment above it, `// > ` or `# > `, that quotes the request word for word. */
function unquoted(task: Task): string[] {
  const lines = readFileSync(join(task.dir, REPOS[task.repo].hidden), 'utf8').split('\n');
  const request = squash(`${task.title}\n${task.request}`);
  const bad: string[] = [];
  lines.forEach((line, i) => {
    if (!/^(test\(|def test_)/.test(line)) return;
    const quotes: string[] = [];
    for (let j = i - 1; j >= 0 && lines[j].trim(); j--) if (/^(\/\/|#) > /.test(lines[j])) quotes.unshift(lines[j].replace(/^(\/\/|#) > /, ''));
    if (!quotes.length) bad.push(`"${line}" doesn't quote the request`);
    for (const q of quotes) if (!request.includes(squash(q))) bad.push(`the request doesn't say "${q}"`);
  });
  return bad;
}

let wrongs = 0;
for (const task of tasks) {
  const problem = (text: string) => problems.push(`${task.id}: ${text}`);
  const scope = scopeRubric(task.request, { id: task.repo, name: task.repo, location: `/${task.repo}` } as never);
  if (!scope.ready) problem(`the request isn't ready: ${scope.questions.join(' ')}`);
  const { track, rationale } = complexityScore(task.request, undefined, { files: installed[task.repo].files, maxFiles: DEFAULT_CONFIG.budgets.maxFiles, criticalPaths: [] } as never);
  if (track !== 'XS' && track !== 'S') problem(`lightsOff makes it ${track}, which needs a person's approval. ${rationale}`);
  unquoted(task).forEach(problem);
  if (task.wrong.length < 3) problem('needs at least three wrong solutions');
  jobs.push(async () => {
    const r = await variant(task, () => {});
    if (!r.own) problem(`the starting repo fails its own tests\n${r.output}`);
    if (r.hidden) problem('the starting repo already passes the hidden tests');
  }, async () => {
    const r = await variant(task, (dir) => applySolution(task, dir));
    if (!r.own || !r.hidden) problem(`the correct solution fails\n${r.output}`);
  }, ...task.wrong.map((wrong) => async () => {
    wrongs++;
    const r = await variant(task, (dir) => applyWrong(task, wrong, dir));
    if (r.hidden) problem(`the hidden tests miss a wrong solution: ${wrong.name}`);
  }));
}

try {
  await Promise.all(Array.from({ length: Math.max(2, Math.floor(availableParallelism() / 2)) }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) await job();
  }));
} finally {
  rmSync(base, { recursive: true, force: true });
}
if (problems.length) {
  console.error(problems.sort().join('\n'));
  process.exit(1);
}
console.log(`${tasks.length} tasks are fair: ${wrongs} wrong solutions were all noticed.`);
