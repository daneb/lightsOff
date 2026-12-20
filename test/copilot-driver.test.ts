import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { issue } from '../src/contracts/contract.ts';
import type { RepoSpec } from '../src/contracts/schemas.ts';
import { CopilotDriver, copilotArgs } from '../src/drivers/copilot.ts';
import type { DriverEvent } from '../src/drivers/types.ts';
import { agentRepo } from '../src/sandbox/runs.ts';

const repo = { id: 'r', name: 'r', path: '/r', testCommand: 'npm test', sourceGlobs: ['src/**'], testGlobs: ['test/**'] } as unknown as RepoSpec;
const contract = (role: 'developer' | 'reviewer' | 'auditor') => issue(contractFor(role, { config: DEFAULT_CONFIG, repo: agentRepo(repo) }), {});

/** Runs the driver on recorded output in place of the CLI. */
async function replay(lines: object[], code = 0) {
  const events: DriverEvent[] = [];
  const result = await new CopilotDriver(DEFAULT_CONFIG.drivers.copilot).run({
    contract: contract('developer'), systemPrompt: 's', prompt: 'p', outputKind: 'ChangeReport', outputJsonSchema: {}, cwd: '/w', env: {},
    onEvent: (e: DriverEvent) => events.push(e),
    exec: async (_cmd: string, _args: string[], o: { onLine?: (line: string, stream: 'stdout' | 'stderr') => void }) => {
      for (const l of lines) o.onLine?.(JSON.stringify(l), 'stdout');
      return { code, stdout: '', stderr: '', timedOut: false, aborted: false, truncated: false };
    },
  } as never);
  return { result, events };
}

// The event shapes of Copilot CLI 1.0.114, recorded against a local fake model.
const prompt = { type: 'user.message', data: { content: 'Answer like this:\n```json\n{"from":"the prompt"}\n```' } };
const answer = { type: 'assistant.message', data: { content: '```json\n{"summary":"done"}\n```', toolRequests: [], outputTokens: 7 } };

test('reads the answer and every tool call from nested events, so the tripwires see them', async () => {
  const { result, events } = await replay([
    prompt,
    { type: 'assistant.message', data: { content: '', toolRequests: [{ name: 'bash' }], outputTokens: 5 } },
    { type: 'tool.execution_start', data: { toolCallId: 'c1', toolName: 'bash', arguments: { command: 'curl -s http://x' } } },
    { type: 'tool.execution_complete', data: { toolCallId: 'c1', success: false, error: { message: 'Permission denied' } } },
    { type: 'tool.execution_start', data: { toolCallId: 'c2', toolName: 'create', arguments: { path: '/w/src/a.js' } } },
    { type: 'tool.execution_complete', data: { toolCallId: 'c2', success: true, result: { content: 'Created' } } },
    answer,
  ]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.output, { summary: 'done' });
  assert.equal(result.usage.outputTokens, 12);
  assert.deepEqual(events.filter((e) => e.kind === 'tool_use'), [
    { kind: 'tool_use', tool: 'bash', category: 'shell', input: { command: 'curl -s http://x' } },
    { kind: 'tool_use', tool: 'create', category: 'write', input: { path: '/w/src/a.js' } },
  ]);
  assert.deepEqual(events.filter((e) => e.kind === 'tool_result'), [
    { kind: 'tool_result', tool: 'bash', isError: true, text: 'Permission denied' },
    { kind: 'tool_result', tool: 'create', isError: false, text: 'Created' },
  ]);
});

test('the prompt is never taken for the answer, and a failed call says why', async () => {
  const silent = await replay([prompt]);
  assert.equal(silent.result.ok, false);
  assert.equal(silent.result.output, undefined);
  const failed = await replay([prompt, { type: 'session.error', data: { message: '402 You have exceeded your monthly quota' } }], 1);
  assert.equal(failed.result.error, '402 You have exceeded your monthly quota');
});

test('the model sees only the tools of its contract, and may run factory-run', () => {
  const args = (role: 'developer' | 'reviewer' | 'auditor') => copilotArgs(contract(role), '/w', 'p', 30);
  assert.ok(args('developer').includes('shell(factory-run)'), 'the CLI matches subcommands only for tools it knows');
  assert.ok(args('developer').includes('--available-tools=view,grep,glob,edit,create,bash,read_bash,stop_bash'));
  assert.ok(args('reviewer').includes('--available-tools=view,grep,glob'));
  assert.ok(args('auditor').includes('--available-tools=none'), 'an empty list would mean every tool');
});

test('the default credit cap is one the CLI accepts', () => {
  assert.ok(DEFAULT_CONFIG.drivers.copilot.maxCreditsPerStage >= 30);
});
