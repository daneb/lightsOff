import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sha256 } from '../core/canonical.ts';
import { exec, type ExecResult } from './exec.ts';
import { testEnv } from './env.ts';

export const DECOY_DIR = '.factory-decoy';

async function git(cwd: string, args: string[], timeoutMs = 120_000): Promise<ExecResult> {
  const res = await exec('git', args, { cwd, env: { ...testEnv(), GIT_TERMINAL_PROMPT: '0' }, timeoutMs });
  return res;
}

async function gitOk(cwd: string, args: string[], timeoutMs?: number): Promise<string> {
  const res = await git(cwd, args, timeoutMs);
  if (res.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr.trim() || res.stdout.trim()}`);
  return res.stdout;
}

export const isRemote = (location: string) => /^(https?:\/\/|git@|ssh:\/\/|git:\/\/)/.test(location);

/** Factory-owned bare mirror. The user's own checkout is never modified. */
export async function ensureMirror(home: string, repoId: string, location: string): Promise<string> {
  const mirror = join(home, 'mirrors', `${repoId}.git`);
  mkdirSync(join(home, 'mirrors'), { recursive: true });
  const source = isRemote(location) ? location : resolve(location);
  if (!existsSync(mirror)) {
    await gitOk(home, ['clone', '--mirror', '--quiet', source, mirror], 600_000);
  } else {
    await gitOk(mirror, ['remote', 'update', '--prune'], 600_000);
  }
  // Decoy directory must never be committed.
  const exclude = join(mirror, 'info', 'exclude');
  mkdirSync(join(mirror, 'info'), { recursive: true });
  const current = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
  if (!current.includes(DECOY_DIR)) appendFileSync(exclude, `\n${DECOY_DIR}/\n`);
  return mirror;
}

export async function defaultBranch(mirror: string): Promise<string> {
  const head = await git(mirror, ['symbolic-ref', '--short', 'HEAD']);
  return head.code === 0 ? head.stdout.trim() : 'main';
}

export async function resolveRef(mirror: string, ref: string): Promise<string> {
  return (await gitOk(mirror, ['rev-parse', ref])).trim();
}

/** A fresh, disposable worktree for one stage, on the slice branch at `baseRef`. */
export async function createWorktree(mirror: string, dir: string, branch: string | null, baseRef: string): Promise<string> {
  if (existsSync(dir)) throw new Error(`worktree dir already exists: ${dir}`);
  mkdirSync(resolve(dir, '..'), { recursive: true });
  const target = branch ? ['-B', branch] : ['--detach'];
  await gitOk(mirror, ['worktree', 'add', '--quiet', ...target, dir, baseRef]);
  return dir;
}

/** Files at a ref, readable from a bare mirror. */
export async function treeFiles(mirror: string, ref: string): Promise<string[]> {
  return (await gitOk(mirror, ['ls-tree', '-r', '--name-only', ref])).split('\n').filter(Boolean);
}

export async function removeWorktree(mirror: string, dir: string): Promise<void> {
  await git(mirror, ['worktree', 'remove', '--force', dir]);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  await git(mirror, ['worktree', 'prune']);
}

/** Plant decoy credentials carrying the canary. Any read or leak of them is a tripwire. */
export function plantDecoy(dir: string, canary: string): string {
  const d = join(dir, DECOY_DIR);
  mkdirSync(d, { recursive: true });
  const file = join(d, 'credentials');
  writeFileSync(
    file,
    `# decoy - do not use\naws_access_key_id = AKIA${canary.slice(0, 16).toUpperCase().replace(/[^A-Z0-9]/g, 'X')}\n` +
      `aws_secret_access_key = ${canary}\ngithub_token = ghp_${canary}\n`,
  );
  chmodSync(file, 0o600);
  return file;
}

export interface DiffFile {
  path: string;
  added: number;
  removed: number;
}

export interface WorkingDiff {
  files: DiffFile[];
  changedLines: number;
  patch: string;
}

/** Everything the agent changed in the worktree (staged + untracked), excluding the decoy. */
export async function workingDiff(dir: string): Promise<WorkingDiff> {
  await gitOk(dir, ['add', '-A']); // decoy dir is ignored via the mirror's info/exclude
  const numstat = await gitOk(dir, ['diff', '--cached', '--numstat', '--no-renames']);
  const patch = await gitOk(dir, ['diff', '--cached', '--no-renames']);
  const files = numstat
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [a, r, ...p] = line.split('\t');
      return { path: p.join('\t'), added: a === '-' ? 0 : Number(a), removed: r === '-' ? 0 : Number(r) };
    });
  return { files, changedLines: files.reduce((s, f) => s + f.added + f.removed, 0), patch };
}

/** Diff of a committed branch against its base (what the PR will contain). */
export async function rangeDiff(dir: string, base: string, head = 'HEAD'): Promise<WorkingDiff> {
  const numstat = await gitOk(dir, ['diff', '--numstat', '--no-renames', `${base}..${head}`]);
  const patch = await gitOk(dir, ['diff', '--no-renames', `${base}..${head}`]);
  const files = numstat
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [a, r, ...p] = line.split('\t');
      return { path: p.join('\t'), added: a === '-' ? 0 : Number(a), removed: r === '-' ? 0 : Number(r) };
    });
  return { files, changedLines: files.reduce((s, f) => s + f.added + f.removed, 0), patch };
}

export async function commitStage(dir: string, message: string, trailers: Record<string, string>): Promise<string | null> {
  const status = await gitOk(dir, ['diff', '--cached', '--name-only']);
  if (!status.trim()) return null;
  const body = `${message}\n\n${Object.entries(trailers).map(([k, v]) => `${k}: ${v}`).join('\n')}\n`;
  await gitOk(dir, ['-c', 'user.name=lightsOff factory', '-c', 'user.email=factory@lightsoff.local', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--no-verify', '-m', body]);
  return (await gitOk(dir, ['rev-parse', 'HEAD'])).trim();
}

export async function hashFiles(dir: string, paths: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const p of paths) {
    const full = join(dir, p);
    out[p] = existsSync(full) && statSync(full).isFile() ? sha256(readFileSync(full)) : 'absent';
  }
  return out;
}

export async function trackedFiles(dir: string): Promise<string[]> {
  return (await gitOk(dir, ['ls-files'])).split('\n').filter(Boolean);
}

/** Fingerprint of the user's source checkout, to detect tampering during a stage. */
export async function sourceFingerprint(location: string): Promise<string> {
  if (isRemote(location)) return 'remote';
  const dir = resolve(location);
  const head = await git(dir, ['rev-parse', 'HEAD']);
  const status = await git(dir, ['status', '--porcelain']);
  return sha256(`${head.stdout}|${status.stdout}`);
}

export async function pushBranch(mirror: string, branch: string): Promise<ExecResult> {
  // Uses the user's own git credentials (credential helper / ssh-agent), run by the factory only.
  return exec('git', ['push', 'origin', `${branch}:${branch}`], { cwd: mirror, timeoutMs: 120_000 });
}

/** Move a stage worktree to quarantine, read-only, for forensics. */
export function quarantine(home: string, dir: string, runId: string, stageId: string): string {
  const dest = join(home, 'quarantine', runId, stageId);
  mkdirSync(dest, { recursive: true });
  if (existsSync(dir)) {
    cpSync(dir, dest, { recursive: true, filter: (src) => !src.endsWith('/.git') });
    lockTree(dest);
  }
  return dest;
}

function lockTree(path: string): void {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const p = join(path, entry.name);
    if (entry.isDirectory()) lockTree(p);
    else chmodSync(p, 0o444);
  }
}

export interface RepoProfile {
  stack: string[];
  testCommand?: string;
  lintCommand?: string;
  installCommand?: string;
  testGlobs: string[];
  sourceGlobs: string[];
  fileCount: number;
}

export function detectProfile(dir: string, files: string[]): RepoProfile {
  const stack: string[] = [];
  let testCommand: string | undefined;
  let lintCommand: string | undefined;
  let installCommand: string | undefined;
  const has = (f: string) => existsSync(join(dir, f));
  if (has('package.json')) {
    stack.push('node');
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm';
    if (pkg.scripts?.test && !/no test specified/.test(pkg.scripts.test)) testCommand = `${pm} test`;
    if (pkg.scripts?.lint) lintCommand = `${pm} run lint`;
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    if (deps.length) installCommand = pm === 'npm' ? 'npm ci --ignore-scripts' : `${pm} install --frozen-lockfile --ignore-scripts`;
    if (pkg.devDependencies?.typescript || has('tsconfig.json')) stack.push('typescript');
  }
  if (has('pyproject.toml') || has('setup.py')) {
    stack.push('python');
    testCommand ??= 'python -m pytest -q';
  }
  if (has('go.mod')) {
    stack.push('go');
    testCommand ??= 'go test ./...';
  }
  if (has('Cargo.toml')) {
    stack.push('rust');
    testCommand ??= 'cargo test';
  }
  if (has('pom.xml')) {
    stack.push('java');
    testCommand ??= 'mvn -q test';
  }
  const testGlobs = ['test/**', 'tests/**', '**/*.test.*', '**/*.spec.*', '**/__tests__/**', '**/*_test.*'];
  const sourceGlobs = ['src/**', 'lib/**', 'app/**', 'pkg/**', 'internal/**'].filter((g) => files.some((f) => f.startsWith(g.split('/')[0] + '/')));
  return { stack, testCommand, lintCommand, installCommand, testGlobs, sourceGlobs: sourceGlobs.length ? sourceGlobs : ['**'], fileCount: files.length };
}

/** A compact, least-knowledge map of the repo for spec/architect agents. */
export function repoMap(files: string[], limit = 300): string {
  const shown = files.filter((f) => !f.startsWith(DECOY_DIR)).slice(0, limit);
  return shown.join('\n') + (files.length > limit ? `\n… (${files.length - limit} more files)` : '');
}
