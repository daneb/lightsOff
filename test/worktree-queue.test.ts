import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createWorktree, removeWorktree } from '../src/sandbox/workspace.ts';

const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const git = (cwd: string, ...args: string[]) => execFileSync(realGit, ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
let base = '', log = '';
let savedPath: string | undefined;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'lightsoff-wtq-'));
  log = join(base, 'log');
  writeFileSync(log, '');
  mkdirSync(join(base, 'bin'));
  const script = join(base, 'bin', 'git');
  writeFileSync(script, `#!/bin/sh\nif [ "$1" = worktree ]; then\n  echo + >> '${log}'; sleep 0.1; '${realGit}' "$@"; c=$?; echo - >> '${log}'; exit $c\nfi\nexec '${realGit}' "$@"\n`);
  chmodSync(script, 0o755);
  savedPath = process.env.PATH;
  process.env.PATH = `${join(base, 'bin')}${delimiter}${savedPath ?? ''}`;
});

afterEach(() => {
  process.env.PATH = savedPath;
  rmSync(base, { recursive: true, force: true });
});

function makeMirror(name: string): string {
  const up = join(base, `${name}-up`);
  execFileSync(realGit, ['init', '-q', '-b', 'main', up]);
  git(up, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(base, 'clone', '--mirror', '-q', up, join(base, `${name}.git`));
  return join(base, `${name}.git`);
}

function maxConcurrent(): number {
  const marks = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  const running = marks.map((_, i) => marks.slice(0, i + 1).reduce((n, m) => n + (m === '+' ? 1 : -1), 0));
  return Math.max(0, ...running);
}

test('worktree queue: removing one worktree while creating two in the same mirror never overlaps git worktree commands', { timeout: 15_000 }, async () => {
  const mirror = makeMirror('m');
  const old = join(base, 'wt', 'old');
  git(mirror, 'worktree', 'add', '--quiet', '--detach', old, 'main');
  const a = join(base, 'wt', 'a');
  const b = join(base, 'wt', 'b');

  const results = await Promise.all([removeWorktree(mirror, old), createWorktree(mirror, a, null, 'main'), createWorktree(mirror, b, null, 'main')]);

  assert.deepEqual(results, [undefined, a, b]);
  assert.ok(maxConcurrent() <= 1, `expected at most 1 git worktree command at once, saw ${maxConcurrent()}`);
  assert.ok(existsSync(a) && existsSync(b));
});

test('worktree queue: worktree commands on different mirrors still run in parallel', { timeout: 15_000 }, async () => {
  const m1 = makeMirror('m1');
  const m2 = makeMirror('m2');
  const [a, b] = [join(base, 'wt', 'a'), join(base, 'wt', 'b')];

  const results = await Promise.all([createWorktree(m1, a, null, 'main'), createWorktree(m2, b, null, 'main')]);

  assert.deepEqual(results, [a, b]);
  assert.equal(maxConcurrent(), 2);
});

test('worktree queue: a failed create does not block later worktree commands on the same mirror', { timeout: 15_000 }, async () => {
  const mirror = makeMirror('m');
  const bad = join(base, 'wt', 'bad');
  const good = join(base, 'wt', 'good');

  await assert.rejects(createWorktree(mirror, bad, null, 'no-such-ref'));
  const result = await createWorktree(mirror, good, null, 'main');

  assert.equal(result, good);
  assert.ok(existsSync(good));
});
