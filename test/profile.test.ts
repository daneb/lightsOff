import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectProfile, sourceGlobsFor } from '../src/sandbox/workspace.ts';

function repo(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'lightsoff-profile-'));
  for (const [f, c] of Object.entries(files)) writeFileSync(join(dir, f), c);
  return { dir, files: Object.keys(files) };
}
const pkg = (extra: object = {}) => JSON.stringify({ scripts: { test: 'x' }, devDependencies: { typescript: '5' }, ...extra });

test('profile: bun workspaces install with bun, not npm', () => {
  const r = repo({ 'package.json': JSON.stringify({ workspaces: ['packages/*'], scripts: { test: 'bun test' } }), 'bun.lock': '{}' });
  const p = detectProfile(r.dir, r.files);
  assert.equal(p.installCommand, 'bun install --frozen-lockfile --ignore-scripts');
  assert.equal(p.testCommand, 'bun run test');
  assert.ok(p.stack.includes('bun'));
});

test('profile: install command follows the lockfile', () => {
  const cases: [Record<string, string>, string][] = [
    [{ 'package.json': pkg(), 'package-lock.json': '{}' }, 'npm ci --ignore-scripts'],
    [{ 'package.json': pkg() }, 'npm install --ignore-scripts --no-audit --no-fund'],
    [{ 'package.json': pkg(), 'pnpm-lock.yaml': '' }, 'pnpm install --frozen-lockfile --ignore-scripts'],
    [{ 'package.json': pkg(), 'yarn.lock': '' }, 'yarn install --frozen-lockfile --ignore-scripts'],
    [{ 'package.json': pkg(), 'yarn.lock': '', '.yarnrc.yml': '' }, 'yarn install --immutable --mode=skip-build'],
  ];
  for (const [files, expected] of cases) assert.equal(detectProfile(repo(files).dir, Object.keys(files)).installCommand, expected, Object.keys(files).join(','));
});

test('profile: Rust crates fetch, test with cargo, and write tests under tests/', () => {
  const unlocked = repo({ 'Cargo.toml': '[package]\nname = "x"' });
  const p = detectProfile(unlocked.dir, ['Cargo.toml', 'src/lib.rs']);
  assert.ok(p.stack.includes('rust'));
  assert.equal(p.installCommand, 'cargo fetch');
  assert.equal(p.testCommand, 'cargo test');
  assert.ok(p.testGlobs.includes('**/tests/**'));
  assert.deepEqual(p.sourceGlobs, ['src/**']);
  const locked = repo({ 'Cargo.toml': '[workspace]', 'Cargo.lock': '' });
  const w = detectProfile(locked.dir, ['Cargo.toml', 'Cargo.lock', 'crates/core/src/lib.rs', 'crates/cli/src/main.rs', 'crates/core/tests/it.rs']);
  assert.equal(w.installCommand, 'cargo fetch --locked');
  assert.deepEqual(w.sourceGlobs, ['crates/*/src/**'], 'workspace members, not the whole repo');
});

test('profile: workspace monorepos scope source to member src folders', () => {
  assert.deepEqual(sourceGlobsFor(['apps/server/src/index.ts', 'packages/gateway/src/a.ts', 'scripts/x.ts', '.github/actions/src/a.js']), ['apps/*/src/**', 'packages/*/src/**']);
  assert.deepEqual(sourceGlobsFor(['main.py', 'README.md']), ['**']);
});

test('the static check is the lint script, else the typecheck script', () => {
  const lint = repo({ 'package.json': pkg({ scripts: { test: 'x', lint: 'eslint .', typecheck: 'tsc' } }) });
  assert.equal(detectProfile(lint.dir, lint.files).lintCommand, 'npm run lint');
  const tc = repo({ 'package.json': pkg({ scripts: { test: 'x', typecheck: 'tsc --noEmit' } }), 'pnpm-lock.yaml': '' });
  assert.equal(detectProfile(tc.dir, tc.files).lintCommand, 'pnpm run typecheck');
});
