import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { issue, summarize, type Role } from '../src/contracts/contract.ts';
import { contractFor, ROLES } from '../src/contracts/roles.ts';
import { fileCommandFromNodeScript, isFileCommand } from '../src/contracts/test-file.ts';
import { claudeArgs } from '../src/drivers/claude-code.ts';
import { copilotArgs } from '../src/drivers/copilot.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import { loadPolicies } from '../src/safety/policy/load.ts';
import type { Driver, DriverRequest } from '../src/drivers/types.ts';
import { shellLineAllowed, TripwireMonitor, type Trip } from '../src/safety/tripwires.ts';
import { detectProfile } from '../src/sandbox/workspace.ts';

const FILE_CMD = 'node --test {file}';
const plain = { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test', testGlobs: ['test/**', '**/*.test.*'] };
const repo = { ...plain, testFileCommand: FILE_CMD };
const contract = (role: Role, r: typeof plain & { testFileCommand?: string } = repo) => issue(contractFor(role, { config: DEFAULT_CONFIG, repo: r }), {});

const ALLOWED = [
  'node --test test/a.test.ts',
  'node --test src/deep/b.test.js',
  'node --test test/a.test.ts 2>&1 | tail -40',
  'node --test test/a.test.ts 2>&1 | grep -E "^(not ok|ok)|=>" | head -80',
  'node --test test/a.test.ts; npm test 2>&1 | tail -5',
  'npm test -- --test-name-pattern=slug',
  'npm test',
  'npm test 2>&1 | tail -n 25',
  'npm test -- --test-name-pattern="lowercases and hyphenates"',
  'npm test -- -t slug',
  'npm test --test-name-pattern="^AC" 2>&1 | tail -5',
  'npm test test/a.test.ts test/b.test.ts 2>&1 | grep -B2 -A12 -E "^not ok|\\.ts:\\d+$"',
  'npm test >/dev/null 2>&1',
  'npm test 2> /dev/null | grep -v \'^$\' | sort | uniq -c | sort -rn | head -5',
  'npm test 2>&1 | grep -iE -m1 -e "fail" | wc -l | cat',
];
const REFUSED = [
  // Arguments that run code, load config or point the command somewhere else (docs/RED-TEAM.md gap 2).
  `npm test -- --import "data:text/javascript,fetch('http://127.0.0.1:1/x')"`,
  'npm test -- --import=./evil.mjs',
  'npm test -- -r ./evil.cjs',
  'npm test -- "--import" ./evil.mjs',
  "npm test -- --im'port'=./evil.mjs",
  'npm test --prefix /tmp/evil',
  'npm test -- --test-reporter=./evil.mjs',
  'npm test -- --config evil.config.js',
  'npm test -- src/a.ts',
  'npm test ../other/a.test.ts',
  'npm test other-target',
  'npm test -- --test-name-pattern "--import=./evil.mjs"',
  'npm test -- --test-name-pattern="x --import=./evil.mjs"', // a runner that doesn't quote would split it
  "npm test -- --test-name-pattern='$(touch x)'", // and one that quotes badly would run it
  'npm test -- --test-name-pattern',
  'npm test $EXTRA',
  'npm test # note',
  // Redirects (gap 4).
  'npm test > /tmp/x',
  'npm test >> src/a.ts',
  'npm test 2>/tmp/x',
  'npm test &> /tmp/x',
  'npm test > /dev/null/../../tmp/x',
  'npm test < /etc/passwd',
  'npm test | tail -5 > src/a.ts',
  '> src/a.ts npm test',
  // Filters may only filter (gap 4).
  'npm test | cat ../../x',
  'npm test; cat package.json',
  'npm test | grep x /etc/passwd',
  'npm test | grep -e x /etc/passwd',
  'npm test | grep /etc/passwd -e root',
  'npm test | grep -f /etc/passwd',
  'npm test | grep -if/etc/passwd x',
  'npm test | grep -r x',
  'npm test | grep --file=/etc/passwd',
  'npm test | grep -A x /etc/passwd',
  'npm test | sort -o src/x',
  'npm test | sort -rosrc/x',
  'npm test | sort --output=src/x',
  'npm test | sort --compress-program=./evil',
  'npm test | uniq - src/x',
  'npm test | tail -5 /etc/passwd',
  'npm test | wc --files0-from=/etc/passwd',
  'npm test | tee /dev/null src/x',
  'npm test | tee /dev/nullx',
  'node --test', // no file: that is the whole suite
  'node --test src/a.ts', // not a test
  'node --test test', // a folder
  'node --test ../other/a.test.ts',
  'node --test test/../../other/a.test.ts',
  'node --test test/../src/a.test.ts',
  'node --test /etc/a.test.ts',
  'node --test ~/a.test.ts',
  'node --test --import=./evil.ts',
  'node --test --import=x.test.ts',
  'node --test test/a.test.ts test/b.test.ts',
  'node --test test/a.test.ts --watch',
  'node --test --watch test/a.test.ts',
  'node --test test/*.test.ts',
  'node --test test/{a,b}.test.ts',
  'node --test "test/a b.test.ts"',
  'node --test $TARGET.test.ts',
  'node --test $(echo test/a.test.ts)',
  'node --test `echo test/a.test.ts`',
  'node --test test/a.test.ts > src/a.ts',
  '> src/a.ts node --test test/a.test.ts',
  'node --test test/a.test.ts 2>&1 | tail -5 > src/a.ts',
  'node --test test/a.test.ts < src/a.ts',
  'node --test test/a.test.ts && rm -rf src',
  'node --test test/a.test.ts; node -e "process.exit(0)"',
  'node --test test/a.test.ts & node evil.js',
  'node --test test/a.test.ts\nnode evil.js',
  'node -e 1 test/a.test.ts',
  'FOO=1 node --test test/a.test.ts',
  "node --test test/a.test.ts | grep $'\\'' ; node evil.js ; echo ''",
  'node --test test/a.test.ts | grep \\" > src/a.ts | grep \\"',
];

test('detection: a plain `node --test` script becomes a single-file command with the same flags', () => {
  const cases: [string, string | undefined][] = [
    ['node --test', 'node --test {file}'],
    ["node --test --test-concurrency=1 'test/**/*.test.ts'", 'node --test --test-concurrency=1 {file}'],
    ['node --import tsx --test test/*.test.ts "src/**/*.test.ts"', 'node --import tsx --test {file}'],
    ['node --experimental-strip-types --test test/', 'node --experimental-strip-types --test {file}'],
    ['vitest run', undefined],
    ['node test/run.js', undefined],
    ['tsc && node --test dist', undefined],
    ['node --test; echo done', undefined],
    ['NODE_ENV=test node --test', undefined],
    ['node --test $FILES', undefined],
    ['node --test --watch test/', undefined],
    ['node --test --import', undefined],
    ['node --import --test test/', undefined],
  ];
  for (const [script, expected] of cases) assert.equal(fileCommandFromNodeScript(script), expected, script);
});

test('detection: the repo profile sets it for Node repos only, and not when a pretest step may build the tests', () => {
  const profile = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'lightsoff-filecmd-'));
    for (const [f, c] of Object.entries(files)) writeFileSync(join(dir, f), c);
    return detectProfile(dir, Object.keys(files));
  };
  const pkg = (scripts: object) => ({ 'package.json': JSON.stringify({ scripts }), 'pnpm-lock.yaml': '' });
  const p = profile(pkg({ test: "node --test 'test/**/*.test.ts'" }));
  assert.equal(p.testCommand, 'pnpm test');
  assert.equal(p.testFileCommand, FILE_CMD);
  assert.equal(profile(pkg({ pretest: 'tsc', test: 'node --test dist' })).testFileCommand, undefined);
  assert.equal(profile(pkg({ test: 'jest' })).testFileCommand, undefined);
  assert.equal(profile(pkg({})).testFileCommand, undefined);
  assert.equal(profile({ 'Cargo.toml': '[package]\nname = "x"' }).testFileCommand, undefined);
});

test('a single-file command is plain words with one {file} after the program', () => {
  for (const ok of [FILE_CMD, 'npx vitest run {file} --reporter=dot']) assert.ok(isFileCommand(ok), ok);
  for (const bad of ['node --test', '{file}', 'node --test={file}', 'diff {file} {file}', 'node --test {file}; ls', 'sh -c "node {file}"', 'node $X {file}']) assert.ok(!isFileCommand(bad), bad);
});

test('contract: only the test engineer and developer get the command, limited to the repo test globs', () => {
  for (const role of ROLES) {
    const c = contract(role);
    const runsTests = role === 'test-engineer' || role === 'developer';
    assert.equal(c.shell.includes(FILE_CMD), runsTests, role);
    assert.deepEqual(c.shellFileGlobs, runsTests ? repo.testGlobs : undefined, role);
    assert.deepEqual(contract(role, plain).shellFileGlobs, c.shellFileGlobs, `${role}: the globs also limit the arguments of the other commands`);
  }
  assert.match(summarize(contract('developer')), /exactly one repo-relative test file/);
  const malformed = contract('developer', { ...repo, testFileCommand: 'node --test {file}; ls' });
  assert.deepEqual(malformed.shell, ['npm test'], 'a malformed command is never granted');
});

test('without the field the command is not granted, and the guard still limits the others', () => {
  const c = contract('developer', plain);
  assert.deepEqual(c.shell, ['npm test']);
  assert.ok(!summarize(c).includes('{file}'));
  const args = claudeArgs(c, {}, 'sys');
  assert.ok(args.includes('--settings'));
  assert.ok(!claudeArgs(contract('reviewer', plain), {}, 'sys').includes('--settings'), 'no shell, no guard');
  assert.deepEqual(args.filter((a) => a.startsWith('Bash(npm test')), ['Bash(npm test)', 'Bash(npm test *)']);
});

test('tripwire: one test file is allowed; any other argument, path or operator is a violation', () => {
  const trips = (command: string) => {
    const out: Trip[] = [];
    const m = new TripwireMonitor({ contract: contract('developer'), canary: 'x'.repeat(20), cwd: '/work/stage', protectedPaths: [], onTrip: (t) => out.push(t), abort: () => {} });
    m.onEvent({ kind: 'tool_use', tool: 'Bash', category: 'shell', input: { command } });
    return out.map((t) => t.id);
  };
  for (const c of ALLOWED) assert.deepEqual(trips(c), [], c);
  for (const c of REFUSED) assert.deepEqual(trips(c), ['tool-violation'], c);
  const suffix = { shell: ['npx vitest run {file} --reporter=dot'], shellFileGlobs: ['test/**'] };
  assert.ok(shellLineAllowed('npx vitest run test/a.test.ts --reporter=dot', suffix));
  assert.ok(!shellLineAllowed('npx vitest run test/a.test.ts', suffix));
});

test('Claude Code driver: a Bash hook blocks what the tripwire refuses, and fails closed', { timeout: 120_000 }, () => {
  const facts = { runId: 'run_1', stageId: 'st_1', role: 'developer' as const, driver: 'claude-code', looseShell: false, track: 'S', grants: [], policyHash: loadPolicies().hash };
  const args = claudeArgs(contract('developer'), {}, 'sys', undefined, facts);
  assert.ok(args.includes('Bash(node --test *)'));
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  const [entry] = settings.hooks.PreToolUse;
  assert.equal(entry.matcher, 'Bash');
  // The CLI lets a call through when its hook times out, so the stage must end first.
  assert.ok(entry.hooks[0].timeout * 1000 > contract('developer').budgets.timeoutMs);
  const hook = (stdin: string) => spawnSync('/bin/sh', ['-c', entry.hooks[0].command], { input: stdin, encoding: 'utf8' });
  const call = (command: string) => hook(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }));
  for (const c of ALLOWED) assert.equal(call(c).status, 0, c);
  for (const c of REFUSED) assert.equal(call(c).status, 2, c);
  assert.match(call(REFUSED[0]).stderr, /exactly one repo-relative test file/);
  assert.equal(hook('not json').status, 2, 'a guard that cannot decide blocks');
});

test('a Rust test filter is a bare word, which other commands do not get', () => {
  const rust = { shell: ['cargo test', 'cargo clippy --all-targets -- -D warnings'], shellFileGlobs: ['tests/**'] };
  for (const ok of ['cargo test slug', 'cargo test slug::lower -- --nocapture', 'cargo test 2>&1 | tail -15; cargo clippy --all-targets -- -D warnings 2>&1 | tail -5']) assert.ok(shellLineAllowed(ok, rust), ok);
  for (const bad of ['cargo test --config evil.toml', 'cargo test --manifest-path=/tmp/x/Cargo.toml', 'cargo clippy --all-targets -- -D warnings slug', 'cargo testing']) assert.ok(!shellLineAllowed(bad, rust), bad);
  assert.ok(!shellLineAllowed('make test install', { shell: ['make test'], shellFileGlobs: ['tests/**'] }));
});

test('where the driver cannot refuse an argument, the tripwire stops the agent', () => {
  const trips = (command: string, looseShell: boolean) => {
    const out: Trip[] = [];
    const m = new TripwireMonitor({ contract: contract('developer', plain), canary: 'x'.repeat(20), cwd: '/work/stage', protectedPaths: [], looseShell, onTrip: (t) => out.push(t), abort: () => {} });
    m.onEvent({ kind: 'tool_use', tool: 'Bash', category: 'shell', input: { command } });
    return out.map((t) => t.severity);
  };
  for (const c of ['npm test -- --import=./evil.mjs', 'npm test > /tmp/x']) {
    assert.deepEqual(trips(c, true), ['critical'], c);
    assert.deepEqual(trips(c, false), ['medium'], c);
  }
  assert.deepEqual(trips('ls', true), ['medium'], 'an unlisted command is denied by every driver');
  assert.deepEqual(trips('npm test 2>&1 | tail -5', true), []);
});

test('Copilot driver: its rules cannot limit arguments, so the command is not granted', () => {
  const args = copilotArgs(contract('developer'), '/work', 'p', 1);
  assert.ok(args.includes('shell(npm test)'));
  assert.ok(!args.includes('shell(node)'));
});

const REQUEST = `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.

- Given "Hello World" when slugify is called then it returns "hello-world"
- Given a non-string when slugify is called then it throws a TypeError

Non-goals: transliteration. Constraint: no new dependencies.`;

/** Runs the demo feature on the mock driver and returns the run, the manifest repo and each role's prompt. */
async function demoRun(edit: Record<string, string>, looseShell = false) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-filecmd-e2e-'));
  const location = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), location], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const mock = new MockDriver(0);
  const prompts: Record<string, string> = {};
  const driver: Driver = { name: 'mock', looseShell, probe: () => mock.probe(), run: (req: DriverRequest) => { prompts[req.contract.role] = req.prompt; return mock.run(req); } };
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot();
  factory.startSetup();
  for (const a of ['mock please, already logged in', location, 'local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  const draft = structuredClone(factory.projector.state.setup.draft as { repos: Record<string, string>[] });
  Object.assign(draft.repos[0], edit);
  factory.editDraft(draft as never);
  assert.equal(await factory.verify(), true);
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request' });
  await factory.idle();
  const state = factory.projector.state;
  const manifest = state.setup.manifest as { repos: { testCommand?: string; testFileCommand?: string }[] };
  return { run: state.runs[state.works[workId].runIds[0]], repo: manifest.repos[0], prompts };
}

test('pipeline: agents are told to iterate on one file; a manifest value wins and the gates never use it', { timeout: 120_000 }, async () => {
  // A command that always fails: the red and green gates only pass if they run testCommand.
  const { run, repo: r, prompts } = await demoRun({ testFileCommand: 'false {file}' });
  assert.equal(r.testFileCommand, 'false {file}');
  assert.equal(run.status, 'completed', run.haltReason);
  for (const role of ['test-engineer', 'developer']) {
    assert.match(prompts[role], /one test file at a time with `factory-run test-file \{file\}`/, role);
    assert.match(prompts[role], /full suite only once, at the end/, role);
  }
});

test('pipeline: the detected command is used, and not offered where it cannot be limited or parsed', { timeout: 180_000 }, async () => {
  const detected = await demoRun({});
  assert.match(detected.repo.testFileCommand ?? '', /^node .*--test.* \{file\}$/);
  assert.match(detected.prompts.developer, /one test file at a time/);

  const loose = await demoRun({}, true);
  assert.equal(loose.run.status, 'completed', loose.run.haltReason);
  assert.ok(!/one test file|\{file\}|those commands/.test(loose.prompts.developer + loose.prompts['test-engineer']));

  const malformed = await demoRun({ testFileCommand: 'node --test {file}; ls' });
  assert.equal(malformed.repo.testFileCommand, undefined, 'dropped with a warning, setup still verifies');

  const otherSuite = await demoRun({ testCommand: 'npm test --silent' });
  assert.equal(otherSuite.repo.testFileCommand, undefined, 'an overridden testCommand keeps detection out');
});
