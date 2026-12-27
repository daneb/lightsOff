import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { issue } from '../src/contracts/contract.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { claudeArgs, SHELL_FACTS, type ShellFacts } from '../src/drivers/claude-code.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest } from '../src/drivers/types.ts';
import { loadPolicies } from '../src/safety/policy/load.ts';
import { DECOY_DIR } from '../src/sandbox/workspace.ts';

/** Notes the facts every agent's driver gets, and whether its contract has shell commands. */
class Recorder extends MockDriver {
  seen: { role: string; shell: boolean; path: boolean; facts: ShellFacts | null }[] = [];
  override async run(req: DriverRequest) {
    const json = req.env[SHELL_FACTS];
    this.seen.push({ role: req.contract.role, shell: req.contract.shell.length > 0, path: !!req.env.PATH, facts: json ? JSON.parse(json) : null });
    return super.run(req);
  }
}

test('every agent with shell commands, and no other, gets the facts of its own stage', { timeout: 60_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-hook-facts-')), dir = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), dir], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const driver = new Recorder(0);
  const f = new Factory(createDeps(config, { mock: driver }));
  f.boot(); f.startSetup();
  for (const a of ['mock', dir, 'Stay local only, no push and no pr', 'defaults are fine']) await f.setupAnswer(a);
  driver.seen = [];
  const grants = ['src/slugify.js'];
  const id = await f.submitWork({ title: 'slugify', request: 'Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nNon-goals: transliteration. Constraint: no new dependencies.', mode: 'request', grants });
  await f.idle();
  f.approvePlan(id);
  await f.idle();
  const work = f.projector.state.works[id];
  assert.equal(work.status, 'done');
  const runId = work.runIds[0];
  const stages = [...f.deps.ledger.stream(runStream(runId))].filter((e) => e.type === 'stage.started');
  const stageOf = (role: string) => stages.find((e) => e.payload.role === role)?.payload.stageId;
  for (const { role, shell, path, facts } of driver.seen) {
    assert.ok(path, `${role} keeps its environment`);
    if (!shell) { assert.equal(facts, null, role); continue; }
    assert.deepEqual(facts, { runId, stageId: stageOf(role), role, driver: 'mock', looseShell: false, track: (work.plan as { track: string }).track, grants, policyHash: f.deps.policies.hash }, role);
  }
  const withShell = driver.seen.filter((s) => s.shell).map((s) => s.role);
  assert.ok(withShell.includes('developer') && withShell.includes('test-engineer') && withShell.length < driver.seen.length, withShell.join());
  f.deps.ledger.close();
});

test('the hook judges the whole tool input, not only the command', { timeout: 20_000 }, () => {
  const contract = issue(contractFor('developer', { config: DEFAULT_CONFIG, repo: { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test' } }), {});
  const facts: ShellFacts = { runId: 'r', stageId: 's', role: 'developer', driver: 'claude-code', looseShell: false, track: 'S', grants: [], policyHash: loadPolicies().hash };
  const args = claudeArgs(contract, {}, 'sys', undefined, facts);
  const command = JSON.parse(args[args.indexOf('--settings') + 1]).hooks.PreToolUse[0].hooks[0].command;
  const hook = (description: string) => spawnSync('/bin/sh', ['-c', command], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm test', description } }), encoding: 'utf8' });
  assert.equal(hook('run the tests').status, 0);
  const r = hook(`look at ${DECOY_DIR}`);
  assert.deepEqual([r.status, r.stderr.startsWith("Refused by the factory's policies: ")], [2, true], r.stderr);
});
