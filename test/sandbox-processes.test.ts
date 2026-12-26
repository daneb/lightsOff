import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { confine, macProfile, sandboxState, type SandboxPolicy } from '../src/sandbox/sandbox.ts';

const state = await sandboxState(DEFAULT_CONFIG);
// Inside a factory sandbox (the factory working on itself) macOS can't start another one to test.
const opts = { skip: state.ok && state.kind === 'inherited' && 'already inside a factory sandbox', timeout: 30_000 };
// vmmap alone has taken over 20 s on GitHub's Intel Macs.
const PROBE_MS = 60_000;
const macOnly = { ...opts, timeout: 5 * PROBE_MS, skip: process.platform !== 'darwin' ? 'macOS only' : opts.skip };

const SIGNAL = '(deny signal) (allow signal (target same-sandbox))';
const PROCESS_INFO = '(deny process-info*) (allow process-info* (target same-sandbox)) (allow process-info-listpids)';
const TASK_PORT = '(deny mach-priv-task-port mach-task-name) (allow mach-priv-task-port mach-task-name (target same-sandbox))';
const PROCARGS = '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))';

function policy(level: SandboxPolicy['level']): SandboxPolicy {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lightsoff-processes-')));
  mkdirSync(join(base, 'tmp'));
  return { level, cwd: base, tmp: join(base, 'tmp'), read: [], write: [] };
}

const lines = (level: SandboxPolicy['level']) => { const p = policy(level); const out = macProfile(p).split('\n'); rmSync(p.cwd, { recursive: true, force: true }); return out; };

/** Runs a shell script inside the sandbox at this level and returns what it printed. */
function inside(level: SandboxPolicy['level'], script: string): string {
  const p = policy(level);
  const c = confine(p, { cmd: '/bin/sh', args: ['-c', script] });
  const r = spawnSync(c.cmd, c.args, { cwd: p.cwd, encoding: 'utf8', timeout: PROBE_MS });
  rmSync(p.cwd, { recursive: true, force: true });
  return `${r.stdout}\n${r.stderr}`;
}

const lsofListing = (pid: number) => new RegExp(`^\\S+\\s+${pid}\\s`, 'm');
const pgrepMatch = (pid: number) => new RegExp(`^${pid}$`, 'm');
const memoryMap = /__TEXT|MALLOC/;

test('repo level: the three process-inspection lines follow the signal line', { timeout: 30_000 }, () => {
  const l = lines('repo');
  const at = l.indexOf(SIGNAL);
  assert.ok(at >= 0, 'signal line present');
  assert.deepEqual(l.slice(at + 1, at + 4), [PROCESS_INFO, TASK_PORT, PROCARGS]);
});

test('driver level: the three process-inspection lines follow the signal line', { timeout: 30_000 }, () => {
  const l = lines('driver');
  const at = l.indexOf(SIGNAL);
  assert.ok(at >= 0, 'signal line present');
  assert.deepEqual(l.slice(at + 1, at + 4), [PROCESS_INFO, TASK_PORT, PROCARGS]);
});

test('driver level: mach-lookup denies com.apple.sysmond as well as the services it denied before', { timeout: 30_000 }, () => {
  const deny = lines('driver').find((x) => x.startsWith('(deny mach-lookup '));
  assert.ok(deny, 'a (deny mach-lookup …) line');
  assert.ok(deny.includes('(global-name "com.apple.sysmond")'), deny);
  assert.ok(deny.includes('(global-name "com.apple.pasteboard.1")'), deny);
  assert.ok(deny.includes('(global-name "com.apple.coreservices.launchservicesd")'), deny);
  assert.ok(deny.includes('(global-name "com.apple.coreservices.appleevents")'), deny);
});

test('repo level: denies every mach-lookup and does not allow com.apple.sysmond', { timeout: 30_000 }, () => {
  const l = lines('repo');
  assert.ok(l.includes('(deny mach-lookup)'));
  const allow = l.find((x) => x.startsWith('(allow mach-lookup '));
  assert.ok(allow, 'an (allow mach-lookup …) line');
  assert.ok(!allow.includes('com.apple.sysmond'), allow);
});

test('macOS: sandboxed commands cannot inspect a process outside the sandbox, at either level', macOnly, (t) => {
  const marker = `lightsoff-outside-${process.pid}-${Date.now()}`;
  const outside = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', marker], { stdio: 'ignore' });
  t.after(() => { outside.kill('SIGKILL'); });
  const pid = outside.pid!;

  // The control: outside the sandbox the probes do see it.
  const vmmapOut = spawnSync('/usr/bin/vmmap', [String(pid)], { encoding: 'utf8', timeout: PROBE_MS });
  const lsofOut = spawnSync('/usr/sbin/lsof', ['-p', String(pid)], { encoding: 'utf8', timeout: PROBE_MS });
  assert.match(vmmapOut.stdout, memoryMap, vmmapOut.stderr);
  assert.match(lsofOut.stdout, lsofListing(pid), lsofOut.stderr);

  const script = `/usr/bin/vmmap ${pid} 2>&1; echo '<<lsof>>'; /usr/sbin/lsof -p ${pid} 2>&1; echo '<<pgrep>>'; /usr/bin/pgrep -f ${marker} 2>&1; echo '<<end>>'`;
  const repo = inside('repo', script);
  const driver = inside('driver', script);

  assert.match(repo, /<<end>>/, repo);
  assert.doesNotMatch(repo.split('<<lsof>>')[0], memoryMap, 'repo: vmmap');
  assert.doesNotMatch(repo.split('<<lsof>>')[1].split('<<pgrep>>')[0], lsofListing(pid), 'repo: lsof');
  assert.doesNotMatch(repo.split('<<pgrep>>')[1], pgrepMatch(pid), 'repo: pgrep');
  assert.match(driver, /<<end>>/, driver);
  assert.doesNotMatch(driver.split('<<lsof>>')[0], memoryMap, 'driver: vmmap');
  assert.doesNotMatch(driver.split('<<lsof>>')[1].split('<<pgrep>>')[0], lsofListing(pid), 'driver: lsof');
  assert.doesNotMatch(driver.split('<<pgrep>>')[1], pgrepMatch(pid), 'driver: pgrep');
});

test('macOS: sandboxed commands can still inspect a child they started', macOnly, () => {
  const out = inside('repo', `/bin/sleep 30 & c=$!; trap 'kill $c 2>/dev/null' EXIT; echo "CHILD=$c"; /usr/sbin/lsof -p $c 2>&1`);
  const child = Number(/CHILD=(\d+)/.exec(out)?.[1]);
  assert.ok(child > 0, out);
  assert.match(out, lsofListing(child), out);
});
