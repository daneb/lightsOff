import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileCommandFromNodeScript } from '../contracts/test-file.ts';
import { sha256 } from '../core/canonical.ts';
import { exec, type ExecResult } from './exec.ts';
import { buildFolder, testEnv } from './env.ts';

export const DECOY_DIR = '.factory-decoy';
export const MIRROR_EXCLUDES = [`${DECOY_DIR}/`, 'node_modules/', '/target/', '/Cargo.lock'];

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

/** Branch namespace the factory writes. Upstream updates never touch it. */
export const FACTORY_PREFIX = 'factory/';

const mirrorLocks = new Map<string, Promise<unknown>>();

/** Run `fn` after any earlier call for the same key has finished, so two runs never fetch at once. */
function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (mirrorLocks.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  mirrorLocks.set(key, next.catch(() => {}));
  return next;
}

/** Queue key for a mirror's `git worktree` commands; its own key so a slow fetch in `ensureMirror` doesn't hold up stages. */
const worktreesOf = (mirror: string) => `${mirror}#worktrees`;

/**
 * Factory-owned bare mirror. The user's own checkout is never modified.
 *
 * Upstream branches and tags are fetched into the mirror, but factory branches (`keepPrefixes`,
 * always including `factory/`) are excluded with negative refspecs and nothing is pruned. A plain
 * `--mirror` update with `--prune` deleted every factory branch that upstream didn't have,
 * including the branch of a run still in progress.
 */
export async function ensureMirror(home: string, repoId: string, location: string, keepPrefixes: string[] = []): Promise<string> {
  const mirror = join(home, 'mirrors', `${repoId}.git`);
  return serialized(mirror, async () => {
    mkdirSync(join(home, 'mirrors'), { recursive: true });
    const source = isRemote(location) ? location : resolve(location);
    const existed = existsSync(mirror);
    if (!existed) await gitOk(home, ['clone', '--mirror', '--quiet', source, mirror], 600_000);
    // Not a push mirror: with remote.origin.mirror=true every `git push origin <branch>` fails, and
    // the default `+refs/*:refs/*` fetch would overwrite factory branches.
    await gitOk(mirror, ['config', 'remote.origin.mirror', 'false']);
    await gitOk(mirror, ['config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*']);
    if (existed) {
      const keep = [...new Set([FACTORY_PREFIX, ...keepPrefixes])].filter((p) => /^[\w.-]+(\/[\w.-]+)*\/$/.test(p));
      await gitOk(mirror, ['fetch', '--quiet', 'origin', '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*', ...keep.map((p) => `^refs/heads/${p}*`)], 600_000);
    }
    // Never committed by a stage: the decoy, dependency folders and build output, and lockfiles a
    // build generates when the repo doesn't track one. (info/exclude never hides tracked files.)
    const exclude = join(mirror, 'info', 'exclude');
    mkdirSync(join(mirror, 'info'), { recursive: true });
    const current = (existsSync(exclude) ? readFileSync(exclude, 'utf8') : '').split('\n');
    const missing = MIRROR_EXCLUDES.filter((line) => !current.includes(line));
    if (missing.length) appendFileSync(exclude, `\n${missing.join('\n')}\n`);
    return mirror;
  });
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
  await serialized(worktreesOf(mirror), () => gitOk(mirror, ['worktree', 'add', '--quiet', ...target, dir, baseRef]));
  return dir;
}

/** Files at a ref, readable from a bare mirror. */
export async function treeFiles(mirror: string, ref: string): Promise<string[]> {
  return (await gitOk(mirror, ['ls-tree', '-r', '--name-only', ref])).split('\n').filter(Boolean);
}

export async function removeWorktree(mirror: string, dir: string): Promise<void> {
  await serialized(worktreesOf(mirror), () => git(mirror, ['worktree', 'remove', '--force', dir]));
  // A process that is still exiting can add files while the tree is being deleted (ENOTEMPTY), so retry.
  for (const path of [dir, buildFolder(dir)]) if (existsSync(path)) await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await serialized(worktreesOf(mirror), () => git(mirror, ['worktree', 'prune']));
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

/**
 * A path the factory itself is about to write in a worktree. Code under test ran there and may have left a link that
 * leads outside, which the sandbox stops that code from following but wouldn't stop the factory.
 */
export function insideWorktree(dir: string, path: string): string {
  const full = join(dir, path);
  let parent = dirname(full);
  while (!existsSync(parent)) parent = dirname(parent);
  const root = realpathSync(dir);
  const at = realpathSync(parent);
  if (at !== root && !at.startsWith(root + sep)) throw new Error(`${path} leads outside the worktree through a link`);
  if (lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${path} was replaced by a link`);
  return full;
}

/**
 * Git runs programs that a repository's own config names, and the factory runs git outside the sandbox. So a worktree
 * must still have the `.git` file the factory made, and no repository planted inside it.
 */
function checkGitFolders(dir: string): void {
  const walk = (at: string) => {
    for (const e of readdirSync(at, { withFileTypes: true })) {
      if (e.name.toLowerCase() === '.git' && !(at === dir && e.isFile())) throw new Error(`a git repository was planted in the worktree at ${join(at, e.name)}`);
      if (e.isDirectory() && e.name !== 'node_modules' && !(at === dir && (e.name === 'target' || e.name === DECOY_DIR))) walk(join(at, e.name));
    }
  };
  const own = lstatSync(join(dir, '.git'), { throwIfNoEntry: false });
  if (!own?.isFile() || !/^gitdir: .+\/worktrees\/[^/]+\s*$/.test(readFileSync(join(dir, '.git'), 'utf8'))) throw new Error('the worktree\'s .git file was replaced');
  walk(dir);
}

/** Everything the agent changed in the worktree (staged + untracked), excluding the decoy. */
export async function workingDiff(dir: string): Promise<WorkingDiff> {
  checkGitFolders(dir);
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
  testFileCommand?: string;
  lintCommand?: string;
  installCommand?: string;
  testGlobs: string[];
  sourceGlobs: string[];
  fileCount: number;
}

/** A mixed Python/Rust repo built by maturin: a Cargo.toml plus a pyproject.toml naming maturin as its build backend. */
function isMaturinRepo(dir: string, has: (f: string) => boolean): boolean {
  if (!has('Cargo.toml') || !has('pyproject.toml')) return false;
  return /^\s*build-backend\s*=\s*["']maturin["']/m.test(readFileSync(join(dir, 'pyproject.toml'), 'utf8'));
}

export function detectProfile(dir: string, files: string[]): RepoProfile {
  const stack: string[] = [];
  let testCommand: string | undefined;
  let testFileCommand: string | undefined;
  let lintCommand: string | undefined;
  let installCommand: string | undefined;
  const has = (f: string) => existsSync(join(dir, f));
  if (has('package.json')) {
    stack.push('node');
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const pm = has('bun.lock') || has('bun.lockb') ? 'bun' : has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm';
    if (pkg.scripts?.test && !/no test specified/.test(pkg.scripts.test)) testCommand = pm === 'bun' ? 'bun run test' : `${pm} test`;
    else if (pm === 'bun' && files.some((f) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f))) testCommand = 'bun test';
    // A `pretest` script may build what the tests run against, so a direct `node --test` could test stale code.
    if (typeof pkg.scripts?.test === 'string' && !pkg.scripts.pretest) testFileCommand = fileCommandFromNodeScript(pkg.scripts.test);
    // A lint script if there is one, else a typecheck script: either way, the repo's own static check.
    if (pkg.scripts?.lint) lintCommand = `${pm} run lint`;
    else if (pkg.scripts?.typecheck) lintCommand = `${pm} run typecheck`;
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    if (deps.length || pkg.workspaces) {
      installCommand =
        pm === 'bun' ? 'bun install --frozen-lockfile --ignore-scripts'
        : pm === 'pnpm' ? 'pnpm install --frozen-lockfile --ignore-scripts'
        : pm === 'yarn' ? (has('.yarnrc.yml') ? 'yarn install --immutable --mode=skip-build' : 'yarn install --frozen-lockfile --ignore-scripts')
        : has('package-lock.json') || has('npm-shrinkwrap.json') ? 'npm ci --ignore-scripts'
        : 'npm install --ignore-scripts --no-audit --no-fund';
    }
    if (pm === 'bun') stack.push('bun');
    if (pkg.devDependencies?.typescript || has('tsconfig.json')) stack.push('typescript');
  }
  if (has('pyproject.toml') || has('setup.py')) {
    stack.push('python');
    if (isMaturinRepo(dir, has)) {
      // PyO3 extension: build it into the uv-managed venv offline, then run pytest from that venv.
      stack.push('maturin');
      const uvSync = files.includes('uv.lock') ? 'uv sync --locked --no-install-project' : 'uv sync --no-install-project';
      installCommand ??= `${uvSync} && ${files.includes('Cargo.lock') ? 'cargo fetch --locked' : 'cargo fetch'}`;
      testCommand ??= 'UV_OFFLINE=1 UV_NO_CACHE=1 CARGO_NET_OFFLINE=true .venv/bin/maturin develop --uv -q && .venv/bin/python -m pytest -q';
    }
    testCommand ??= 'python -m pytest -q';
  }
  if (has('go.mod')) {
    stack.push('go');
    testCommand ??= 'go test ./...';
  }
  const extraTestGlobs: string[] = [];
  if (has('Cargo.toml')) {
    stack.push('rust');
    // Integration tests live in tests/ (per crate in a workspace) and use only the public API,
    // so the test engineer never has to edit source files to add #[cfg(test)] modules.
    const locked = files.includes('Cargo.lock');
    installCommand ??= locked ? 'cargo fetch --locked' : 'cargo fetch';
    testCommand ??= 'cargo test';
    lintCommand ??= 'cargo clippy --all-targets -- -D warnings';
    extraTestGlobs.push('**/tests/**');
  }
  if (has('pom.xml')) {
    stack.push('java');
    testCommand ??= 'mvn -q test';
  }
  const testGlobs = ['test/**', 'tests/**', '**/*.test.*', '**/*.spec.*', '**/__tests__/**', '**/*_test.*', ...extraTestGlobs];
  return { stack, testCommand, testFileCommand, lintCommand, installCommand, testGlobs, sourceGlobs: sourceGlobsFor(files), fileCount: files.length };
}

/**
 * Where source code lives: top-level src/lib/app/pkg/internal, plus `src/` folders of workspace
 * members (Cargo workspaces, npm/pnpm/bun workspaces), e.g. `crates/<any>/src/**`. Falls back to
 * everything only when no conventional layout exists.
 */
export function sourceGlobsFor(files: string[]): string[] {
  const globs = new Set<string>();
  for (const f of files) {
    const parts = f.split('/');
    if (parts.length > 1 && ['src', 'lib', 'app', 'pkg', 'internal'].includes(parts[0])) globs.add(`${parts[0]}/**`);
    if (parts.length > 2 && parts[1] === 'src') globs.add(`${parts[0]}/src/**`);
    if (parts.length > 3 && parts[2] === 'src' && !parts[0].startsWith('.')) globs.add(`${parts[0]}/*/src/**`);
  }
  return globs.size ? [...globs].sort() : ['**'];
}

/** A compact, least-knowledge map of the repo for spec/architect agents. */
export function repoMap(files: string[], limit = 300): string {
  const shown = files.filter((f) => !f.startsWith(DECOY_DIR)).slice(0, limit);
  return shown.join('\n') + (files.length > limit ? `\n… (${files.length - limit} more files)` : '');
}
