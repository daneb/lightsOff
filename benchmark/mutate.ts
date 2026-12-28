/** Counts the faults in a run's changed lines that the agents' own tests notice. Those tests only ever run in the factory's sandbox. */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FactoryConfig } from '../src/core/config.ts';
import { changedLines, cosmicRayMutants, strykerMutants, type Mutants } from '../src/benchmark/mutation.ts';
import { testEnv } from '../src/sandbox/env.ts';
import { exec } from '../src/sandbox/exec.ts';
import { runRepoCommand } from '../src/sandbox/runs.ts';
import type { RepoName } from './tasks.ts';

const TIMEOUT = 15 * 60_000;
const TOOLS = join(import.meta.dirname, 'tools');
const STRYKER = join(TOOLS, 'js/node_modules/.bin/stryker');
const PYTHON = join(TOOLS, 'py/.venv/bin');

/** Installs both tools, at the versions their lockfiles name, unless they are there. */
export function installTools(): void {
  if (!existsSync(STRYKER)) execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: join(TOOLS, 'js'), stdio: 'ignore' });
  if (!existsSync(join(PYTHON, 'cosmic-ray'))) execFileSync('uv', ['sync', '--locked'], { cwd: join(TOOLS, 'py'), stdio: 'ignore' });
}

/**
 * Stryker needs a local port, which the sandbox doesn't give. So it runs outside, and only the tests run inside. It must
 * not load a configuration from the repo, which an agent could have written: it gets its own.
 */
async function stryker(dir: string, source: [string, [number, number][]][], home: string): Promise<Mutants> {
  const report = `${dir}-stryker.json`;
  const settings = `${dir}-stryker.conf.json`;
  writeFileSync(settings, JSON.stringify({
    testRunner: 'command',
    commandRunner: { command: `'${process.execPath}' '${join(import.meta.dirname, 'sandboxed-test.ts')}' '${home}'` },
    mutate: source.flatMap(([file, ranges]) => ranges.map(([from, to]) => `${file}:${from}-${to}`)),
    reporters: ['json'], jsonReporter: { fileName: report },
    concurrency: 3, plugins: [], checkers: [], allowConsoleColors: false,
  }));
  const r = await exec(STRYKER, ['run', settings], { cwd: dir, env: testEnv(), timeoutMs: TIMEOUT });
  if (!existsSync(report)) throw new Error(`Stryker wrote no report\n${r.stdout}${r.stderr}`);
  return strykerMutants(readFileSync(report, 'utf8'));
}

export async function mutate(repo: RepoName, dir: string, diff: string, config: FactoryConfig): Promise<Mutants | null> {
  const source = Object.entries(changedLines(diff)).filter(([file]) => file.startsWith('src/') && /\.(js|py)$/.test(file));
  if (!source.length) return null;
  const inside = { ...config, sandbox: { ...config.sandbox, readPaths: [...config.sandbox.readPaths, TOOLS] } };
  const run = (command: string) => runRepoCommand(inside, { id: repo }, 'check', command, { cwd: dir, timeoutMs: TIMEOUT, maxOutputBytes: 50_000_000 });
  if (repo === 'tally') return stryker(dir, source, config.home);
  const lines = source.map(([file, ranges]) => `${JSON.stringify(file.slice('src/'.length))} = ${JSON.stringify(ranges.map(([from, to]) => `${from}-${to}`))}`);
  writeFileSync(join(dir, 'cosmic-ray.toml'), `[cosmic-ray]
module-path = "src"
timeout = 20.0
excluded-modules = []
test-command = ${JSON.stringify(`'${PYTHON}/python' -m pytest -q -x`)}

[cosmic-ray.distributor]
name = "local"

[cosmic-ray.filters.line-filter.lines]
${lines.join('\n')}
`);
  const tool = `'${PYTHON}/cosmic-ray'`;
  const r = await run(`${tool} init cosmic-ray.toml faults.sqlite && '${PYTHON}/cr-filter-lines' --config cosmic-ray.toml faults.sqlite && ${tool} exec cosmic-ray.toml faults.sqlite && ${tool} dump faults.sqlite > faults.json`);
  if (r.code !== 0) throw new Error(`Cosmic Ray failed\n${r.stdout}${r.stderr}`);
  return cosmicRayMutants(readFileSync(join(dir, 'faults.json'), 'utf8'));
}
