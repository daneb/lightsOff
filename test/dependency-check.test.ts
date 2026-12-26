import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkDependencies } from '../src/deps/check.ts';
import type { FetchJson } from '../src/deps/registry.ts';
import type { SecurityFinding } from '../src/contracts/schemas.ts';

const T = { timeout: 30_000 };
const NOW = new Date('2026-01-01T00:00:00.000Z');

/** A throwaway git repository with one commit per entry (path -> file text); returns its dir and commit ids. */
function makeRepo(t: TestContext, commits: Record<string, string>[]): { dir: string; shas: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'lightsoff-depcheck-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, maxBuffer: 100_000_000 }).toString().trim();
  git('init', '-q', '-b', 'master');
  const shas = commits.map((files, i) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', `c${i}`);
    return git('rev-parse', 'HEAD');
  });
  return { dir, shas };
}

function counting(answer: FetchJson = async () => ({ status: 404, body: null })) {
  const stats = { calls: 0, inFlight: 0, maxInFlight: 0 };
  const fetchJson: FetchJson = async (url) => {
    stats.calls++;
    stats.inFlight++;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    await new Promise((r) => setImmediate(r));
    stats.inFlight--;
    return answer(url);
  };
  return { stats, fetchJson };
}

const pnpmLock = (packages: string) => `lockfileVersion: '9.0'\n\npackages:\n\n${packages}`;
const pnpmEntry = (key: string) => `  ${key}:\n    resolution: {integrity: sha512-x}\n\n`;
const leftRepo = (t: TestContext) =>
  makeRepo(t, [{ 'package.json': '{"name":"app"}' }, { 'package.json': '{"name":"app","dependencies":{"left":"1.0.0"}}' }]);

test('AC1: a package that is not in the registry gives one high finding', T, async (t) => {
  const { dir, shas } = leftRepo(t);
  const { fetchJson } = counting();
  const findings = await checkDependencies(dir, shas[0]!, shas[1]!, ['package.json'], fetchJson, NOW);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.severity, 'high');
  assert.match(findings[0]?.message ?? '', /not in the npm registry/);
});

test('AC1: no changed manifest gives [] without calling fetchJson', T, async (t) => {
  const { dir, shas } = leftRepo(t);
  const { stats, fetchJson } = counting();
  const findings = await checkDependencies(dir, shas[0]!, shas[1]!, ['src/a.js'], fetchJson, NOW);
  assert.deepEqual(findings, []);
  assert.equal(stats.calls, 0);
});

test('AC2: a lockfile-only change marks the package direct from the unchanged package.json', T, async (t) => {
  const pkg = '{"name":"app","dependencies":{"expres":"^1.0.0"}}';
  const { dir, shas } = makeRepo(t, [
    { 'package.json': pkg, 'pnpm-lock.yaml': pnpmLock(pnpmEntry('expres@1.0.0')) },
    { 'pnpm-lock.yaml': pnpmLock(pnpmEntry('expres@4.0.0')) },
  ]);
  const body = {
    versions: { '1.0.0': {}, '4.0.0': {} },
    time: { created: '2020-01-01T00:00:00.000Z', '1.0.0': '2020-01-01T00:00:00.000Z', '4.0.0': '2020-06-01T00:00:00.000Z' },
  };
  const fetchJson: FetchJson = async () => ({ status: 200, body });
  const findings = await checkDependencies(dir, shas[0]!, shas[1]!, ['pnpm-lock.yaml'], fetchJson, NOW);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.severity, 'high');
  assert.match(findings[0]?.message ?? '', /express/);
});

test('AC3: a root package.json made invalid JSON gives one could-not-be-checked finding', T, async (t) => {
  const { dir, shas } = makeRepo(t, [{ 'package.json': '{"name":"app"}' }, { 'package.json': '{ not json' }]);
  const { fetchJson } = counting();
  const findings = await checkDependencies(dir, shas[0]!, shas[1]!, ['package.json'], fetchJson, NOW);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.severity, 'high');
  assert.equal(findings[0]?.cwe, 'CWE-1357');
  assert.match(findings[0]?.message ?? '', /could not be checked/);
  assert.match(findings[0]?.message ?? '', /package\.json/);
  assert.ok((findings[0]?.remediation ?? '').length > 0);
});

test('AC3: an invalid fixture package.json unchanged in both commits causes no finding', T, async (t) => {
  const { dir, shas } = makeRepo(t, [
    { 'package.json': '{"name":"app"}', 'test/fixture/package.json': '{ not json' },
    { 'package.json': '{"name":"app","version":"2.0.0"}' },
  ]);
  const { fetchJson } = counting();
  const findings = await checkDependencies(dir, shas[0]!, shas[1]!, ['package.json'], fetchJson, NOW);
  assert.deepEqual(findings, []);
});

test('AC4: a base that is not a commit resolves to one could-not-be-checked finding', T, async (t) => {
  const { dir, shas } = leftRepo(t);
  const { fetchJson } = counting();
  const findings = await checkDependencies(dir, 'f'.repeat(40), shas[1]!, ['package.json'], fetchJson, NOW);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.severity, 'high');
  assert.equal(findings[0]?.cwe, 'CWE-1357');
  assert.match(findings[0]?.message ?? '', /could not be checked/);
});

test('AC4: a 6 MB lockfile is read in full, past exec default output limit', T, async (t) => {
  const big = `lockfileVersion: '9.0'\n\nsettings:\n  padding: ${'x'.repeat(6_000_000)}\n\npackages:\n\n${pnpmEntry('zzz-last@1.0.0')}`;
  const { dir, shas } = makeRepo(t, [{ 'README.md': 'x' }, { 'pnpm-lock.yaml': big }]);
  const { fetchJson } = counting();
  const findings = await checkDependencies(dir, shas[0]!, shas[1]!, ['pnpm-lock.yaml'], fetchJson, NOW);
  const last = findings.filter((f: SecurityFinding) => f.message.includes('zzz-last@1.0.0') && f.message.includes('not in the npm registry'));
  assert.equal(last.length, 1);
});

test('AC5: at most 1000 lookups, at most 8 in flight, the rest could not be checked', T, async (t) => {
  const entries = Array.from({ length: 1003 }, (_, i) => pnpmEntry(`pkg-${String(i).padStart(4, '0')}@1.0.0`)).join('');
  const { dir, shas } = makeRepo(t, [{ 'README.md': 'x' }, { 'pnpm-lock.yaml': pnpmLock(entries) }]);
  const { stats, fetchJson } = counting();
  const findings = await checkDependencies(dir, shas[0]!, shas[1]!, ['pnpm-lock.yaml'], fetchJson, NOW);
  assert.equal(stats.calls, 1000);
  assert.ok(stats.maxInFlight <= 8, `max in flight was ${stats.maxInFlight}`);
  assert.equal(findings.filter((f: SecurityFinding) => f.message.includes('could not be checked')).length, 3);
});

test('AC6: a directory that is not a git repository resolves to one could-not-be-checked finding', T, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lightsoff-depcheck-nogit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { fetchJson } = counting();
  const findings = await checkDependencies(dir, 'HEAD~1', 'HEAD', ['package.json'], fetchJson, NOW);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.severity, 'high');
  assert.equal(findings[0]?.cwe, 'CWE-1357');
  assert.match(findings[0]?.message ?? '', /could not be checked/);
  assert.ok((findings[0]?.remediation ?? '').length > 0);
});

test('AC6: an error thrown by fetchJson resolves to a finding with its message', T, async (t) => {
  const { dir, shas } = leftRepo(t);
  const fetchJson: FetchJson = async () => {
    throw new Error('registry exploded');
  };
  const findings = await checkDependencies(dir, shas[0]!, shas[1]!, ['package.json'], fetchJson, NOW);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.severity, 'high');
  assert.equal(findings[0]?.cwe, 'CWE-1357');
  assert.match(findings[0]?.message ?? '', /could not be checked/);
  assert.match(findings[0]?.message ?? '', /registry exploded/);
  assert.ok((findings[0]?.remediation ?? '').length > 0);
});

test('files below node_modules are neither a changed manifest nor read', T, async (t) => {
  const text = '{"dependencies":{"left":"1.0.0"}}', inside = ['node_modules/q/package.json', 'packages/a/node_modules/q/package.json'];
  const { dir, shas } = makeRepo(t, [{ 'package.json': '{}' }, { 'package.json': '{ }', [inside[0]!]: text, [inside[1]!]: text }]);
  const { stats, fetchJson } = counting();
  for (const changed of [inside, ['package.json', ...inside]]) {
    assert.deepEqual(await checkDependencies(dir, shas[0]!, shas[1]!, changed, fetchJson, NOW), []);
  }
  assert.equal(stats.calls, 0);
});

test('a package from another source is reported without a lookup', T, async (t) => {
  const { dir, shas } = makeRepo(t, [{ 'package.json': '{}' }, { 'package.json': '{"dependencies":{"left":"github:o/r"}}' }]);
  const { stats, fetchJson } = counting();
  const findings = await checkDependencies(dir, shas[0]!, shas[1]!, ['package.json'], fetchJson, NOW);
  assert.deepEqual([findings.length, stats.calls], [1, 0]);
  assert.match(findings[0]!.message, /github:o\/r/);
});

test('package-lock.json is read, and the age of a package is measured from `now`', T, async (t) => {
  const lock = (packages: object) => JSON.stringify({ lockfileVersion: 3, packages });
  const { dir, shas } = makeRepo(t, [{ 'package-lock.json': lock({}) }, { 'package-lock.json': lock({ 'node_modules/left': { version: '1.0.0' } }) }]);
  const { fetchJson } = counting(async () => ({ status: 200, body: { versions: { '1.0.0': {} }, time: { '1.0.0': '2025-12-30T00:00:00.000Z' } } }));
  const findings = await checkDependencies(dir, shas[0]!, shas[1]!, ['package-lock.json'], fetchJson, NOW);
  assert.equal(findings.length, 1);
  assert.match(findings[0]!.message, /^left@1\.0\.0: .*less than 7 days ago/);
});

test('a ref that looks like a git option is never taken for one', T, async (t) => {
  const { dir, shas } = leftRepo(t);
  const { fetchJson } = counting();
  for (const [base, head] of [['--name-status', shas[1]!], [shas[0]!, '--name-status']]) {
    const findings = await checkDependencies(dir, base!, head!, ['package.json'], fetchJson, NOW);
    assert.equal(findings.length, 1);
    assert.match(findings[0]!.message, /could not be checked: .*Not a valid object name --name-status/s);
  }
});
