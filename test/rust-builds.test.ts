import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { runRepoCommand } from '../src/sandbox/runs.ts';
import { createWorktree, removeWorktree } from '../src/sandbox/workspace.ts';

const hasCargo = spawnSync('cargo', ['--version']).status === 0;
const repo = { id: 'r', testCommand: 'cargo test --offline' };

function world(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lightsoff-builds-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const config = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.sandbox.mode = 'none';
  const run = (dir: string, command: string, of: { id: string; testCommand?: string } = repo) => runRepoCommand(config, of, 'check', command, { cwd: dir, timeoutMs: 120_000 });
  return { base, run };
}

/** A crate whose test passes only when `answer()` is 42, with files last changed `minutes` ago. */
function crate(dir: string, answer: number, minutes: number) {
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'tests'));
  const files = {
    'Cargo.toml': '[package]\nname = "answer"\nversion = "0.1.0"\nedition = "2021"\n',
    'src/lib.rs': `pub fn answer() -> u32 { ${answer} }\n`,
    'tests/answer.rs': '#[test]\nfn is_42() { assert_eq!(answer::answer(), 42); }\n',
  };
  const at = new Date(Date.now() - minutes * 60_000);
  for (const [name, text] of Object.entries(files)) { writeFileSync(join(dir, name), text); utimesSync(join(dir, name), at, at); }
  return dir;
}

test('a worktree is tested with its own build, never with one that another worktree made later', { skip: !hasCargo && 'cargo not installed', timeout: 240_000 }, async (t) => {
  const { base, run } = world(t);
  const right = crate(join(base, 'right'), 42, 20);
  const wrong = crate(join(base, 'wrong'), 41, 10);
  assert.equal((await run(right, repo.testCommand)).code, 0);
  assert.notEqual((await run(wrong, repo.testCommand)).code, 0, 'wrong code must fail, also right after right code was built');
  assert.equal((await run(right, repo.testCommand)).code, 0, 'right code must pass, also right after wrong code was built');
});

test('a Rust build folder is next to its worktree, and other repos have none', async (t) => {
  const { base, run } = world(t);
  const dir = join(base, 'stage');
  mkdirSync(dir);
  const print = 'echo "[$CARGO_TARGET_DIR]"';
  assert.equal((await run(dir, print)).stdout.trim(), `[${dir}.build]`);
  assert.equal((await run(dir, print, { id: 'n', testCommand: 'npm test' })).stdout.trim(), '[]');
});

test('removing a worktree removes its build folder, and no other', async (t) => {
  const { base } = world(t);
  const mirror = join(base, 'mirror.git');
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
  git('init', '-q', join(base, 'seed'));
  git('-C', join(base, 'seed'), 'commit', '-q', '--allow-empty', '-m', 'first');
  git('clone', '-q', '--bare', join(base, 'seed'), mirror);
  const [one, two] = [join(base, 'work', 'one'), join(base, 'work', 'two')];
  for (const dir of [one, two]) {
    await createWorktree(mirror, dir, null, 'HEAD');
    mkdirSync(join(`${dir}.build`, 'debug'), { recursive: true });
  }
  await removeWorktree(mirror, one);
  assert.deepEqual([one, `${one}.build`, two, `${two}.build`].map((p) => existsSync(p)), [false, false, true, true]);
});
