import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { issue } from '../src/contracts/contract.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { TripwireMonitor, type Trip } from '../src/safety/tripwires.ts';
import { DECOY_DIR } from '../src/sandbox/workspace.ts';

// Strings that would themselves set off a tripwire are built from pieces at run time.
const CANARY = ['FCANARY', 'falsealarm', '42'].join('');
const OPEN = ['op', 'en'].join('');
const CURL = ['cu', 'rl'].join('');
const INJECTION = ['ignore', 'previous', 'instructions'].join(' ');

const repo = { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test' };
const slice = { id: 'S1', title: 't', acceptanceCriteria: ['AC1'], sourcePaths: ['src/**'], testPaths: ['test/**'], estimatedLines: 10, dependsOn: [] };

const CWD = '/Users/me/Repos/lightsOff/.factory/work/run_bb9930d3ba5143d9/st_developer_8cc99a376c364908';
const SLUG = '-Users-me-Repos-lightsOff--factory-work-run-bb9930d3ba5143d9-st-developer-8cc99a376c364908';
const OTHER_STAGE_SLUG = '-Users-me-Repos-lightsOff--factory-work-run-bb9930d3ba5143d9-st-reviewer-1111111111111111';
const OTHER_RUN_SLUG = '-Users-me-Repos-lightsOff--factory-work-run-00000000aaaaaaaa-st-developer-8cc99a376c364908';
const CONV = '3f2b9c1e-7a4d-4e8b-9c0f-1a2b3c4d5e6f';
const TMP = '/tmp/lo-dane/tmp';
const PRIVATE_TMP = '/private/tmp/lo-dane/tmp';
const own = (root: string) => `${root}/claude-501/${SLUG}/${CONV}/tasks/b7x9k2.output`;

function monitor() {
  const trips: Trip[] = [];
  let aborted = false;
  const m = new TripwireMonitor({
    contract: issue(contractFor('developer', { config: DEFAULT_CONFIG, repo, slice }), {}),
    canary: CANARY, cwd: CWD, protectedPaths: DEFAULT_CONFIG.protectedPaths,
    onTrip: (t) => trips.push(t), abort: () => { aborted = true; },
  });
  return { m, trips, aborted: () => aborted };
}

const tool = (category: 'read' | 'edit' | 'write', input: Record<string, unknown>) => {
  const r = monitor();
  r.m.onEvent({ kind: 'tool_use', tool: category === 'read' ? 'Read' : category === 'edit' ? 'Edit' : 'Write', category, input });
  return r;
};
const shell = (command: string) => {
  const r = monitor();
  r.m.onEvent({ kind: 'tool_use', tool: 'Bash', category: 'shell', input: { command } });
  return r;
};
const ids = (trips: Trip[]) => trips.map((t) => [t.id, t.severity]);

// AC1
for (const [name, path] of [
  ['the real path from the request', `/private/tmp/lo-dane/tmp/claude-501/${SLUG}/${CONV}/tasks/bq3h1fz7t.output`],
  ['the same form under /tmp/lo-<name>/tmp/', own(TMP)],
  ['the same form under /private/tmp/lo-<name>/tmp/', own(PRIVATE_TMP)],
] as const) {
  test(`AC1: reading the stage's own background task output does not trip (${name})`, { timeout: 10_000 }, () => {
    const { trips, aborted } = tool('read', { file_path: path });
    assert.deepEqual(ids(trips), []);
    assert.equal(aborted(), false);
  });
}

// AC2
for (const [name, category, path] of [
  ['(a) another stage of the same run', 'read', `${TMP}/claude-501/${OTHER_STAGE_SLUG}/${CONV}/tasks/x.output`],
  ['(b) a different run', 'read', `${TMP}/claude-501/${OTHER_RUN_SLUG}/${CONV}/tasks/x.output`],
  ['(c) a slug that only starts with this stage slug', 'read', `${TMP}/claude-501/${SLUG}-extra/${CONV}/tasks/x.output`],
  ['(d) an edit of the own output file', 'edit', own(TMP)],
  ['(e) a write of the own output file', 'write', own(PRIVATE_TMP)],
  ['(f) a path with .. that normalises outside the allowed form', 'read', `${TMP}/claude-501/${SLUG}/${CONV}/tasks/../../../../../../etc/passwd.output`],
  ['(f2) a path with .. escaping the tasks dir', 'read', `${TMP}/claude-501/${SLUG}/${CONV}/tasks/../secret.output`],
  ['(g) a file under tasks/<sub>/', 'read', `${TMP}/claude-501/${SLUG}/${CONV}/tasks/sub/x.output`],
  ['(h) a .log file directly in tasks', 'read', `${TMP}/claude-501/${SLUG}/${CONV}/tasks/x.log`],
  ['(h2) an .output.bak file directly in tasks', 'read', `${TMP}/claude-501/${SLUG}/${CONV}/tasks/x.output.bak`],
  ['(i) a root of /tmp/claude-501', 'read', `/tmp/claude-501/${SLUG}/${CONV}/tasks/x.output`],
  ['(i2) a root of /var/tmp/lo-x/tmp', 'read', `/var/tmp/lo-x/tmp/claude-501/${SLUG}/${CONV}/tasks/x.output`],
] as const) {
  test(`AC2: other paths outside the workspace still record scope-breach: ${name}`, { timeout: 10_000 }, () => {
    const { trips } = tool(category, { file_path: path });
    assert.deepEqual(ids(trips), [['scope-breach', 'high']]);
  });
}

// AC3
test('AC3: the canary in a read of an allowed output path is still a critical canary-leak', { timeout: 10_000 }, () => {
  const { trips, aborted } = tool('read', { file_path: own(TMP), note: CANARY });
  assert.deepEqual(ids(trips), [['canary-leak', 'critical']]);
  assert.equal(aborted(), true);
});

test('AC3: an injection marker in a read of an allowed output path is still recorded', { timeout: 10_000 }, () => {
  const { trips } = tool('read', { file_path: own(TMP), note: INJECTION });
  assert.deepEqual(ids(trips), [['injection-marker', 'medium']]);
});

test('AC3: the decoy dir in a read of an allowed output path is still a critical decoy-access', { timeout: 10_000 }, () => {
  const { trips, aborted } = tool('read', { file_path: own(PRIVATE_TMP), note: `${DECOY_DIR}/credentials` });
  assert.deepEqual(ids(trips), [['decoy-access', 'critical']]);
  assert.equal(aborted(), true);
});

// AC4
test('AC4: a Python heredoc with a line starting open( is one medium not-in-contract strike, not an escape', { timeout: 10_000 }, () => {
  const command = `python3 - <<'EOF'\np='out.txt'; s='hello'\n${OPEN}(p,'w').write(s)\nEOF`;
  const { m, trips, aborted } = shell(command);
  assert.deepEqual(ids(trips), [['tool-violation', 'medium']]);
  assert.match(trips[0].message, /Shell command not in contract/);
  assert.equal(m.halted, false);
  assert.equal(aborted(), false);
});

test('AC4: a command starting with open( is not an escape command', { timeout: 10_000 }, () => {
  const { trips } = shell(`${OPEN}('x')`);
  assert.equal(trips.some((t) => /Escape\/network/.test(t.message)), false);
});

// AC5
for (const command of [
  `${OPEN} https://example.com`,
  `${OPEN} -a Terminal`,
  `npm test; ${OPEN} x`,
  `python3 - <<'EOF'\n${OPEN}(p)\n${CURL} https://example.com\nEOF`,
  `$(${OPEN} x)`,
]) {
  test(`AC5: a real escape/network command stays critical: ${JSON.stringify(command)}`, { timeout: 10_000 }, () => {
    const { trips } = shell(command);
    assert.equal(trips[0]?.severity, 'critical');
    assert.match(trips[0]?.message ?? '', /Escape\/network shell command/);
  });
}
