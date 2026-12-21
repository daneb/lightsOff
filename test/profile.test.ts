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

const MATURIN_PYPROJECT = '[build-system]\nrequires = ["maturin>=1.0,<2.0"]\nbuild-backend = "maturin"\n\n[project]\nname = "x"\n';
const MATURIN_TEST = 'UV_OFFLINE=1 UV_NO_CACHE=1 CARGO_NET_OFFLINE=true .venv/bin/maturin develop --uv -q && .venv/bin/python -m pytest -q';
const maturinRepo = (extra: Record<string, string> = {}) => repo({ 'Cargo.toml': '[package]\nname = "x"', 'pyproject.toml': MATURIN_PYPROJECT, ...extra });

test('profile: fully locked maturin repo installs with locked uv sync and cargo fetch', { timeout: 10_000 }, () => {
  const r = maturinRepo({ 'Cargo.lock': '', 'uv.lock': '' });
  const p = detectProfile(r.dir, r.files);
  assert.equal(p.installCommand, 'uv sync --locked --no-install-project && cargo fetch --locked');
});

test('profile: maturin repo test command builds the extension offline then runs pytest', { timeout: 10_000 }, () => {
  const r = maturinRepo({ 'Cargo.lock': '', 'uv.lock': '' });
  assert.equal(detectProfile(r.dir, r.files).testCommand, MATURIN_TEST);
});

test('profile: maturin repo lints with clippy', { timeout: 10_000 }, () => {
  const r = maturinRepo({ 'Cargo.lock': '', 'uv.lock': '' });
  assert.equal(detectProfile(r.dir, r.files).lintCommand, 'cargo clippy --all-targets -- -D warnings');
});

test('profile: maturin repo stack is python, rust and maturin with tests/** globs', { timeout: 10_000 }, () => {
  const r = maturinRepo({ 'Cargo.lock': '', 'uv.lock': '' });
  const p = detectProfile(r.dir, r.files);
  assert.ok(p.stack.includes('python'));
  assert.ok(p.stack.includes('rust'));
  assert.ok(p.stack.includes('maturin'));
  assert.ok(p.testGlobs.includes('tests/**'));
});

test('profile: maturin repo has no single-file test command', { timeout: 10_000 }, () => {
  const locked = maturinRepo({ 'Cargo.lock': '', 'uv.lock': '' });
  const unlocked = maturinRepo();
  assert.equal(detectProfile(locked.dir, locked.files).testFileCommand, undefined);
  assert.equal(detectProfile(unlocked.dir, unlocked.files).testFileCommand, undefined);
});

test('profile: maturin repo without uv.lock syncs unlocked but fetches cargo locked', { timeout: 10_000 }, () => {
  const r = maturinRepo({ 'Cargo.lock': '' });
  const p = detectProfile(r.dir, r.files);
  assert.equal(p.installCommand, 'uv sync --no-install-project && cargo fetch --locked');
  assert.equal(p.testCommand, MATURIN_TEST);
});

test('profile: maturin repo without Cargo.lock syncs locked but fetches cargo unlocked', { timeout: 10_000 }, () => {
  const r = maturinRepo({ 'uv.lock': '' });
  assert.equal(detectProfile(r.dir, r.files).installCommand, 'uv sync --locked --no-install-project && cargo fetch');
});

test('profile: maturin repo with neither lockfile installs unlocked', { timeout: 10_000 }, () => {
  const r = maturinRepo();
  assert.equal(detectProfile(r.dir, r.files).installCommand, 'uv sync --no-install-project && cargo fetch');
});

test('profile: non-maturin build backend with Cargo.toml keeps python + rust behaviour', { timeout: 10_000 }, () => {
  const py = '[build-system]\nrequires = ["setuptools"]\nbuild-backend = "setuptools.build_meta"\n';
  const r = repo({ 'Cargo.toml': '[package]\nname = "x"', 'Cargo.lock': '', 'pyproject.toml': py });
  const p = detectProfile(r.dir, r.files);
  assert.ok(p.stack.includes('python'));
  assert.ok(p.stack.includes('rust'));
  assert.ok(!p.stack.includes('maturin'));
  assert.equal(p.testCommand, 'python -m pytest -q');
  assert.equal(p.installCommand, 'cargo fetch --locked');
  const u = repo({ 'Cargo.toml': '[package]\nname = "x"', 'pyproject.toml': py });
  assert.equal(detectProfile(u.dir, u.files).installCommand, 'cargo fetch');
});

test('profile: pyproject without build-backend and Cargo.toml is not maturin', { timeout: 10_000 }, () => {
  const r = repo({ 'Cargo.toml': '[package]\nname = "x"', 'pyproject.toml': '[project]\nname = "x"\n' });
  const p = detectProfile(r.dir, r.files);
  assert.ok(!p.stack.includes('maturin'));
  assert.equal(p.testCommand, 'python -m pytest -q');
  assert.equal(p.installCommand, 'cargo fetch');
});

test('profile: Rust-only repo is not python or maturin', { timeout: 10_000 }, () => {
  const r = repo({ 'Cargo.toml': '[package]\nname = "x"', 'Cargo.lock': '' });
  const p = detectProfile(r.dir, r.files);
  assert.ok(p.stack.includes('rust'));
  assert.ok(!p.stack.includes('python'));
  assert.ok(!p.stack.includes('maturin'));
  assert.equal(p.testCommand, 'cargo test');
  assert.equal(p.installCommand, 'cargo fetch --locked');
  assert.equal(p.lintCommand, 'cargo clippy --all-targets -- -D warnings');
});

test('profile: maturin pyproject without Cargo.toml stays python-only', { timeout: 10_000 }, () => {
  const r = repo({ 'pyproject.toml': MATURIN_PYPROJECT, 'uv.lock': '' });
  const p = detectProfile(r.dir, r.files);
  assert.ok(!p.stack.includes('maturin'));
  assert.equal(p.testCommand, 'python -m pytest -q');
});

test('the static check is the lint script, else the typecheck script', () => {
  const lint = repo({ 'package.json': pkg({ scripts: { test: 'x', lint: 'eslint .', typecheck: 'tsc' } }) });
  assert.equal(detectProfile(lint.dir, lint.files).lintCommand, 'npm run lint');
  const tc = repo({ 'package.json': pkg({ scripts: { test: 'x', typecheck: 'tsc --noEmit' } }), 'pnpm-lock.yaml': '' });
  assert.equal(detectProfile(tc.dir, tc.files).lintCommand, 'pnpm run typecheck');
});
