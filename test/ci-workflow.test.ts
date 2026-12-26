import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const workflow = (): string => read('.github/workflows/ci.yml');
const JOBS = ['test', 'licenses', 'secrets', 'security'];
const PINS = [
  'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
  'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
  'pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v6.1.1',
  'gitleaks/gitleaks-action@e0c47f4f8be36e29cdc102c57e68cb5cbf0e8d1e # v3.0.0',
];

/** Text of a top-level job block (2-space indented key under `jobs:`). */
function jobBlock(text: string, name: string): string {
  const m = text.match(new RegExp(`^  ${name}:\\s*\\n((?:(?:    .*)?\\n)*)`, 'm'));
  return m ? m[1] : '';
}

/** Guard checks: throw (via assert) when a gate is missing or weakened. */
const checks = {
  jobs(text: string): void {
    assert.match(text, /^jobs:\s*$/m);
    JOBS.forEach((j) => assert.ok(jobBlock(text, j), `job ${j} missing`));
  },
  triggers(text: string): void {
    assert.match(text, /^on:\s*$/m);
    assert.match(text, /^  pull_request:/m);
    assert.match(text, /^  push:\s*\n\s+branches:\s*(?:\[\s*['"]?master['"]?\s*\]|\n\s+-\s*['"]?master['"]?\s*$)/m);
    assert.doesNotMatch(text, /branches:[^\n]*\bmain\b|^\s+-\s*['"]?main['"]?\s*$/m);
  },
  permissions(text: string): void {
    assert.match(text, /^permissions:\s*\n\s+contents:\s*read\s*$/m);
    assert.doesNotMatch(text, /:\s*write\b/);
  },
  concurrency(text: string): void {
    assert.match(text, /^concurrency:\s*$/m);
    assert.match(text, /group:.*github\.workflow.*github\.ref/);
    assert.match(text, /cancel-in-progress:\s*true/);
  },
  timeouts(text: string): void {
    JOBS.forEach((j) => assert.match(jobBlock(text, j), /timeout-minutes:\s*\d+/, `job ${j} lacks timeout`));
  },
  pins(text: string): void {
    const uses = text.split('\n').filter((l) => /^\s*-?\s*uses:/.test(l));
    assert.ok(uses.length > 0, 'no uses: lines');
    uses.forEach((l) => {
      assert.match(l, /@[0-9a-f]{40} # v\d+\.\d+\.\d+\s*$/, `unpinned: ${l}`);
      assert.ok(PINS.includes(l.replace(/^\s*-?\s*uses:\s*/, '').trim()), `unexpected action: ${l}`);
    });
  },
};

test('AC12: workflow guard checks all pass on the committed ci.yml', () => {
  const text = workflow();
  assert.doesNotThrow(() => checks.jobs(text));
  assert.doesNotThrow(() => checks.triggers(text));
  assert.doesNotThrow(() => checks.permissions(text));
  assert.doesNotThrow(() => checks.concurrency(text));
  assert.doesNotThrow(() => checks.timeouts(text));
  assert.doesNotThrow(() => checks.pins(text));
});

test('AC13: removing a job fails the jobs check', () => {
  const text = workflow().replace(/^  security:/m, '  securityx:');
  assert.throws(() => checks.jobs(text));
});

test('AC13: removing the master trigger fails the triggers check', () => {
  const text = workflow().replace(/master/g, 'main');
  assert.throws(() => checks.triggers(text));
});

test('AC13: contents: write fails the permissions check', () => {
  const text = workflow().replace(/contents:\s*read/, 'contents: write');
  assert.throws(() => checks.permissions(text));
});

test('AC13: removing concurrency fails the concurrency check', () => {
  const text = workflow().replace(/^concurrency:/m, 'xconcurrency:');
  assert.throws(() => checks.concurrency(text));
});

test('AC13: removing a job timeout fails the timeouts check', () => {
  const text = workflow().replace(/^(  licenses:\s*\n(?:    .*\n|\n)*?)\s+timeout-minutes:.*\n/m, '$1');
  assert.throws(() => checks.timeouts(text));
});

test('AC13: a uses: pinned to a tag fails the pins check', () => {
  const text = workflow().replace(/actions\/checkout@[0-9a-f]{40} # v7\.0\.1/, 'actions/checkout@v7 # v7.0.1');
  assert.throws(() => checks.pins(text));
});

test('AC11: test job has 20-minute timeout, other jobs 10 minutes', () => {
  const text = workflow();
  assert.match(jobBlock(text, 'test'), /timeout-minutes:\s*20\b/);
  assert.match(jobBlock(text, 'licenses'), /timeout-minutes:\s*10\b/);
  assert.match(jobBlock(text, 'secrets'), /timeout-minutes:\s*10\b/);
  assert.match(jobBlock(text, 'security'), /timeout-minutes:\s*10\b/);
});

test('AC2/AC3: test job on ubuntu-24.04 runs install, typecheck, test, build:web with pinned setup', () => {
  const job = jobBlock(workflow(), 'test');
  assert.match(job, /runs-on:\s*ubuntu-24\.04/);
  assert.match(job, /version:\s*['"]?11\.0\.9['"]?/);
  assert.match(job, /node-version:\s*['"]?26['"]?/);
  assert.match(job, /cache:\s*pnpm/);
  assert.match(job, /pnpm install --frozen-lockfile[\s\S]*pnpm typecheck[\s\S]*pnpm test[\s\S]*pnpm build:web/);
  assert.doesNotMatch(job, /continue-on-error:\s*true|toolchain/);
});

test('AC4: licenses job installs on Node 26 and runs check:licenses', () => {
  const job = jobBlock(workflow(), 'licenses');
  assert.match(job, /node-version:\s*['"]?26['"]?/);
  assert.match(job, /pnpm install --frozen-lockfile[\s\S]*pnpm check:licenses/);
  assert.doesNotMatch(job, /continue-on-error:\s*true|\|\|\s*true/);
});

test('AC5: secrets job fetches full history and runs gitleaks with GITHUB_TOKEN only', () => {
  const job = jobBlock(workflow(), 'secrets');
  assert.match(job, /fetch-depth:\s*0\b/);
  assert.match(job, /gitleaks\/gitleaks-action@e0c47f4f8be36e29cdc102c57e68cb5cbf0e8d1e # v3\.0\.0/);
  assert.match(job, /GITHUB_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/);
  assert.doesNotMatch(workflow(), /GITLEAKS_LICENSE|continue-on-error:\s*true/);
});

test('AC7: security job audits production dependencies at high level', () => {
  assert.match(jobBlock(workflow(), 'security'), /pnpm audit --prod --audit-level high/);
});

test('AC6: .gitleaks.toml extends defaults and allowlists only aws-access-token in test/safety.test.ts', () => {
  const toml = read('.gitleaks.toml');
  assert.match(toml, /^\[extend\]\s*\n\s*useDefault\s*=\s*true/m);
  assert.match(toml, /aws-access-token/);
  assert.match(toml, /test\/safety\\?\.test\\?\.ts/);
  assert.doesNotMatch(toml, /disabledRules|\[\[rules\]\]|paths\s*=\s*\[[^\]]*,/);
});

test('the macOS tests run in their own workflow, never on a PR: GitHub cancels jobs that wait too long for a Mac', () => {
  assert.doesNotMatch(workflow(), /runs-on:\s*macos/);
  const macos = read('.github/workflows/macos.yml');
  assert.match(macos, /runs-on:\s*macos/);
  assert.match(macos, /^\s+- run: pnpm test$/m);
  assert.match(macos, /^  schedule:/m);
  assert.doesNotMatch(macos, /pull_request/);
  assert.match(jobBlock(macos, 'test-macos'), /timeout-minutes:\s*\d+/);
  checks.permissions(macos);
  checks.pins(macos);
});

test('the quick start runs on clean Ubuntu and macOS machines, outside PRs, with the commands the README prints', () => {
  const quick = read('.github/workflows/quick-start.yml');
  assert.match(quick, /os: \[ubuntu-[\d.]+, macos-\d+-intel\]/);
  assert.match(quick, /^  schedule:/m);
  assert.doesNotMatch(quick, /pull_request/);
  assert.match(jobBlock(quick, 'quick-start'), /timeout-minutes: 15$/m);
  checks.permissions(quick);
  checks.pins(quick);

  const printed = execFileSync(process.execPath, ['.github/quick-start.mjs', '--ubuntu-commands'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' }).trim().split('\n');
  assert.ok(printed.some((c) => c.startsWith('sudo apt install bubblewrap')), printed.join('\n'));
  for (const command of printed) assert.ok(read('README.md').includes(`\n  ${command}\n`), `not in the README: ${command}`);
});
