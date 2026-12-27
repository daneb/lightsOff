import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { issue } from '../src/contracts/contract.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { claudeArgs, ClaudeCodeDriver, SHELL_FACTS, type ShellFacts } from '../src/drivers/claude-code.ts';
import type { DriverRequest, Exec } from '../src/drivers/types.ts';
import { loadPolicies } from '../src/safety/policy/load.ts';

const ROOT = join(import.meta.dirname, '..');
const plain = { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test', testGlobs: ['test/**', '**/*.test.*'] };
const contract = issue(contractFor('developer', { config: DEFAULT_CONFIG, repo: plain }), {});
const facts: ShellFacts = { runId: 'run_1', stageId: 'st_1', role: 'developer', driver: 'claude-code', looseShell: false, track: 'S', grants: [], policyHash: loadPolicies().hash };

const hookCommand = (f?: ShellFacts): string => {
  const args = claudeArgs(contract, {}, 'sys', undefined, f);
  return JSON.parse(args[args.indexOf('--settings') + 1]).hooks.PreToolUse[0].hooks[0].command;
};
const decoded = (command: string) => JSON.parse(Buffer.from(/ ([A-Za-z0-9_-]+) \|\| exit 2$/.exec(command)![1], 'base64url').toString('utf8'));
const runHook = (command: string, line: string) => spawnSync('/bin/sh', ['-c', command], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: line } }), encoding: 'utf8' });

test('AC1: the hook allows a command the contract and the policies both allow', { timeout: 20_000 }, () => {
  const r = runHook(hookCommand(facts), 'npm test');
  assert.equal(r.status, 0, r.stderr);
});

test('AC1: the hook refuses a command the policies refuse, naming the policies', { timeout: 20_000 }, () => {
  const r = runHook(hookCommand({ ...facts, role: 'reviewer' }), 'npm test');
  assert.equal(r.status, 2);
  assert.ok(r.stderr.startsWith("Refused by the factory's policies: "), r.stderr);
});

test('AC1: the hook refuses when it was given no facts', { timeout: 20_000 }, () => {
  const r = runHook(hookCommand(), 'npm test');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not the ones this run started with/);
});

test('AC1: the hook refuses when the facts name another policy set', { timeout: 20_000 }, () => {
  const r = runHook(hookCommand({ ...facts, policyHash: 'f'.repeat(64) }), 'npm test');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not the ones this run started with/);
});

test('AC1: a command outside the contract keeps today\'s message', { timeout: 20_000 }, () => {
  const r = runHook(hookCommand(facts), 'npm test -- --x');
  assert.equal(r.status, 2);
  assert.ok(r.stderr.startsWith('Not in your contract. Run only: '), r.stderr);
});

const copiedHook = (): { command: string; base: string } => {
  const dir = mkdtempSync(join(tmpdir(), 'lightsoff-policy-hook-'));
  cpSync(join(ROOT, 'src'), join(dir, 'src'), { recursive: true });
  cpSync(join(ROOT, 'package.json'), join(dir, 'package.json'));
  const command = hookCommand(facts).replace(join(ROOT, 'src', 'drivers', 'shell-guard.ts'), join(dir, 'src', 'drivers', 'shell-guard.ts'));
  assert.ok(command.includes(dir), 'the hook points at the copy');
  return { command, base: join(dir, 'src', 'safety', 'policy', 'base.cedar') };
};

test('AC2: the hook in an unchanged copy allows the command', { timeout: 20_000 }, () => {
  const { command } = copiedHook();
  assert.equal(runHook(command, 'npm test').status, 0);
});

test('AC2: the hook refuses when a policy was added on disk', { timeout: 20_000 }, () => {
  const { command, base } = copiedHook();
  appendFileSync(base, '\n@id("test.extra")\nforbid (principal is Agent, action == Action::"approve", resource);\n');
  assert.equal(runHook(command, 'npm test').status, 2);
});

test('AC2: the hook refuses when the policies on disk cannot be loaded', { timeout: 20_000 }, () => {
  const { command, base } = copiedHook();
  writeFileSync(base, 'this is not a policy {{{');
  assert.equal(runHook(command, 'npm test').status, 2);
});

const recordRun = async (env: NodeJS.ProcessEnv): Promise<string> => {
  const calls: string[][] = [];
  const exec: Exec = async (_cmd, args) => { calls.push(args); return { code: 0, stdout: '', stderr: '', timedOut: false, truncated: false, aborted: false, durationMs: 0 }; };
  const req: DriverRequest = { contract, systemPrompt: 'sys', prompt: 'p', outputKind: contract.output, outputJsonSchema: {}, cwd: tmpdir(), env, exec, signal: new AbortController().signal, onEvent: () => {} };
  await new ClaudeCodeDriver(DEFAULT_CONFIG.drivers.claudeCode).run(req);
  const settings = JSON.parse(calls[0][calls[0].indexOf('--settings') + 1]);
  return settings.hooks.PreToolUse[0].hooks[0].command;
};

test('AC3: run passes the facts from the environment to the hook', { timeout: 20_000 }, async () => {
  const command = await recordRun({ [SHELL_FACTS]: JSON.stringify(facts) });
  assert.deepEqual(decoded(command).facts, facts);
});

test('AC3: run without the facts variable gives the hook no facts', { timeout: 20_000 }, async () => {
  const command = await recordRun({});
  assert.equal(decoded(command).facts, undefined);
});

test('AC4: runtime.ts gives the driver the sandbox env plus this stage\'s facts', { timeout: 20_000 }, () => {
  const src = readFileSync(join(ROOT, 'src', 'agents', 'runtime.ts'), 'utf8');
  const call = src.slice(src.indexOf('driver.run({'), src.indexOf('onEvent,', src.indexOf('driver.run({')));
  assert.match(call, /sandbox\.env/);
  assert.match(call, /\[SHELL_FACTS\]: JSON\.stringify\(/);
  assert.match(src, /SHELL_FACTS/);
  assert.equal(src.split('policyHash: deps.policies.hash').length - 1 >= 2, true, 'the facts carry the run\'s policy hash');
});
