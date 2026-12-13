import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureMirror, pushBranch } from '../src/sandbox/workspace.ts';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
const heads = (mirror: string) => git(mirror, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').sort();

test('mirror: updates fetch upstream but never delete factory branches, even concurrently', async () => {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-mirror-'));
  const up = join(base, 'up');
  execFileSync('git', ['init', '-q', '-b', 'main', up]);
  git(up, 'commit', '-q', '--allow-empty', '-m', 'one');
  const home = join(base, '.factory');

  const mirror = await ensureMirror(home, 'r', up);
  git(mirror, 'branch', 'factory/wk1/s1', 'main');
  git(mirror, 'branch', 'custom/wk2/s1', 'main');
  git(up, 'commit', '-q', '--allow-empty', '-m', 'two');

  // Three updates at once (e.g. two runs starting and a re-verify): serialized, all succeed.
  await Promise.all([ensureMirror(home, 'r', up, ['custom/']), ensureMirror(home, 'r', up, ['custom/']), ensureMirror(home, 'r', up, ['custom/'])]);
  assert.deepEqual(heads(mirror), ['custom/wk2/s1', 'factory/wk1/s1', 'main']);
  assert.equal(git(mirror, 'rev-parse', 'main'), git(up, 'rev-parse', 'main'), 'upstream commits are fetched');
});

test('mirror: factory branches can be pushed to the origin (no --mirror push mode)', async () => {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-push-'));
  const src = join(base, 'src');
  execFileSync('git', ['init', '-q', '-b', 'main', src]);
  git(src, 'commit', '-q', '--allow-empty', '-m', 'one');
  const origin = join(base, 'origin.git');
  execFileSync('git', ['clone', '-q', '--bare', src, origin]);
  const mirror = await ensureMirror(join(base, '.factory'), 'r', origin);
  git(mirror, 'branch', 'factory/wk1/s1', 'main');
  const res = await pushBranch(mirror, 'factory/wk1/s1');
  assert.equal(res.code, 0, res.stderr);
  assert.ok(git(origin, 'branch', '--list', 'factory/wk1/s1').includes('factory/wk1/s1'));
});
