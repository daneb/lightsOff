import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { issue } from '../src/contracts/contract.ts';
import type { RepoSpec } from '../src/contracts/schemas.ts';
import { SHELL_FACTS } from '../src/drivers/claude-code.ts';
import { GUARD_CONFIG } from '../src/drivers/pi-guard.ts';
import { PiDriver, piArgs, piHosts } from '../src/drivers/pi.ts';
import { DriverRegistry } from '../src/drivers/registry.ts';
import type { Driver, DriverEvent } from '../src/drivers/types.ts';
import { agentRepo } from '../src/sandbox/runs.ts';

const T = { timeout: 10_000 };
const repo = { id: 'r', name: 'r', path: '/r', testCommand: 'npm test', sourceGlobs: ['src/**'], testGlobs: ['test/**'] } as unknown as RepoSpec;
const base = issue(contractFor('developer', { config: DEFAULT_CONFIG, repo: agentRepo(repo) }), {});
const withBudgets = (b: Partial<typeof base.budgets>) => ({ ...base, budgets: { ...base.budgets, ...b } });
const schema = { type: 'object', properties: { summary: { type: 'string' } } };
const keyed = () => ({ 'auth.json': JSON.stringify({ openai: { type: 'api_key', key: `sk-${randomUUID()}` } }) });

/** A Pi settings folder in a temporary folder, with a key made up at run time. */
function settings(t: TestContext, files: Record<string, string> = keyed()) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pi-agent-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}
type Opts = { model?: string; agentDir?: string; env?: NodeJS.ProcessEnv; contract?: typeof base; code?: number; stderr?: string[]; throws?: boolean; stop?: boolean; truncated?: boolean };
type Call = { cmd: string; args: string[]; opts: any; files: string[]; aborted: boolean };
/** Runs the driver on recorded Pi lines in place of Pi. */
async function replay(t: TestContext, lines: (object | string)[], o: Opts = {}) {
  const agentDir = o.agentDir ?? settings(t);
  const events: DriverEvent[] = [], calls: Call[] = [], ctrl = new AbortController();
  const result = await new PiDriver({ bin: 'pi-bin', model: 'model' in o ? o.model : 'openai/gpt-4o', agentDir }).run({
    contract: o.contract ?? base, systemPrompt: 'sys', prompt: 'do it', outputKind: 'ChangeReport', outputJsonSchema: schema, cwd: '/w',
    env: o.env ?? {}, signal: ctrl.signal, onEvent: (e: DriverEvent) => events.push(e),
    exec: async (cmd: string, args: string[], opts: any) => {
      const dir = opts.env?.PI_CODING_AGENT_DIR;
      const call: Call = { cmd, args, opts, files: dir && existsSync(dir) ? readdirSync(dir).sort() : [], aborted: false };
      calls.push(call);
      if (o.throws) throw new Error('spawn failed');
      for (const l of lines) opts.onLine?.(typeof l === 'string' ? l : JSON.stringify(l), 'stdout');
      for (const l of o.stderr ?? []) opts.onLine?.(l, 'stderr');
      if (o.stop) ctrl.abort();
      call.aborted = opts.signal?.aborted === true;
      return { code: o.code ?? 0, stdout: '', stderr: '', timedOut: false, aborted: call.aborted, truncated: o.truncated === true, durationMs: 1 };
    },
  } as never).catch((e: unknown) => ({ ok: false, error: String(e), usage: undefined, output: undefined }));
  return { result, events, calls, agentDir, dir: calls[0]?.opts.env.PI_CODING_AGENT_DIR as string };
}

const usage = { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: { total: 0.01 } };
const said = (text: string, extra: object = {}) => ({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], usage, stopReason: 'stop', ...extra } });
const answer = said('Done.\n```json\n{"summary":"done"}\n```');
const pick = (events: DriverEvent[], kind: DriverEvent['kind']) => events.filter((e) => e.kind === kind) as any[];

test('access names the configured bin, the hosts of the provider, no paths, and a private settings folder', (t) => {
  const agentDir = settings(t, { 'models.json': JSON.stringify({ providers: { openai: { baseUrl: 'https://llm.example.test:8443/v1' } } }) });
  assert.deepEqual(new PiDriver({ bin: 'pi-bin', model: 'openai/gpt-4o', agentDir }).access({}, '/tmp/run'),
    { bin: 'pi-bin', hosts: ['llm.example.test:8443'], read: [], write: [], env: { PI_CODING_AGENT_DIR: join('/tmp/run', 'pi') } });
  assert.deepEqual(new PiDriver({ bin: 'pi', model: 'anthropic/claude-x' }).access({}, '/tmp/run').hosts, piHosts(join(homedir(), '.pi', 'agent'), 'anthropic'));
});
test('run fills the given settings folder, shows it to Pi, and deletes it afterwards', T, async (t) => {
  const given = join(settings(t, {}), 'pi');
  const { result, calls, dir } = await replay(t, [answer], { env: { PI_CODING_AGENT_DIR: given } });
  assert.deepEqual([result.ok, dir, calls[0].files, existsSync(given)], [true, given, ['auth.json', 'models.json'], false]);
});
test('without a given folder run makes a temporary one and deletes it, also when Pi fails, throws or is stopped', T, async (t) => {
  const ok = await replay(t, [answer]), failed = await replay(t, [answer], { code: 1 });
  const thrown = await replay(t, [], { throws: true }), stopped = await replay(t, [answer], { stop: true });
  assert.deepEqual(ok.calls[0].files, ['auth.json', 'models.json']);
  assert.deepEqual([ok.dir, failed.dir, thrown.dir, stopped.dir].map((d) => typeof d === 'string' && existsSync(d)), [false, false, false, false]);
  assert.deepEqual([failed.result.ok, stopped.result.ok], [false, false]);
  assert.equal(stopped.calls[0].aborted, true, 'req.signal aborts the signal given to exec');
});
test('a refused settings folder stops the run and deletes nothing', T, async (t) => {
  const agentDir = settings(t);
  const before = readFileSync(join(agentDir, 'auth.json'), 'utf8');
  const { result, calls } = await replay(t, [answer], { agentDir, env: { PI_CODING_AGENT_DIR: agentDir } });
  assert.deepEqual([result.ok, calls.length, readFileSync(join(agentDir, 'auth.json'), 'utf8')], [false, 0, before]);
  assert.match(String(result.error), /Refusing to write Pi settings into the real settings folder\./);
});
test('a folder that holds the real settings folder is refused and kept', T, async (t) => {
  const parent = settings(t, {}), agentDir = join(parent, 'agent');
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, 'auth.json'), keyed()['auth.json']);
  const { result, calls } = await replay(t, [answer], { agentDir, env: { PI_CODING_AGENT_DIR: parent } });
  assert.deepEqual([result.ok, calls.length, existsSync(join(agentDir, 'auth.json')), readdirSync(parent)], [false, 0, true, ['agent']]);
  assert.match(String(result.error), /holds the real settings folder/);
});
test('output that was cut off fails the run and says so', T, async (t) => {
  const { result } = await replay(t, [answer], { truncated: true });
  assert.deepEqual([result.ok, result.error], [false, 'output budget exceeded']);
});
test('the output budget counts all lines but the progress of a message', T, async (t) => {
  const contract = withBudgets({ maxOutputBytes: 5_000 }), lines = (type: string) => Array(100).fill({ type, text: 'x'.repeat(100) });
  const progress = await replay(t, [...lines('message_update'), answer], { contract }), other = await replay(t, [...lines('turn_end'), answer], { contract });
  assert.deepEqual([progress.result.ok, progress.calls[0].aborted], [true, false]);
  assert.deepEqual([other.result.ok, other.result.error, other.calls[0].aborted], [false, 'output budget exceeded', true]);
});
test('a model not of the form provider/model stops the run before Pi starts', T, async (t) => {
  const runs = [await replay(t, [answer], { model: undefined }), await replay(t, [answer], { model: '' }), await replay(t, [answer], { model: 'gpt-4o' }),
    await replay(t, [answer], { model: '/x' }), await replay(t, [answer], { model: 'openai/' })];
  assert.deepEqual(runs.map((r) => [r.result.ok, r.calls.length, /provider\/model/.test(String(r.result.error))]), Array(5).fill([false, 0, true]));
});
test('a provider settings problem stops the run with that exact reason before Pi starts', T, async (t) => {
  const noKey = await replay(t, [answer], { agentDir: settings(t, {}) });
  const badJson = await replay(t, [answer], { agentDir: settings(t, { 'models.json': '{' }) });
  const command = await replay(t, [answer], { agentDir: settings(t, { 'auth.json': JSON.stringify({ openai: { type: 'api_key', key: '!pass show x' } }) }) });
  assert.deepEqual([noKey, badJson, command].map((r) => [r.result.ok, r.calls.length]), [[false, 0], [false, 0], [false, 0]]);
  assert.deepEqual([noKey, badJson, command].map((r) => String(r.result.error)).map((e, i) => e.includes(['There is no key for this provider.',
    'models.json is not plain JSON.', 'The key is a command or a variable, which the sandbox cannot read.'][i])), [true, true, true]);
});
test('Pi starts once with piArgs, the prompt on stdin, contract limits and the guard settings in its env', T, async (t) => {
  const facts = { role: 'developer', grants: [] };
  const contract = withBudgets({ timeoutMs: 123_456, maxOutputBytes: 654_321 });
  const { calls, dir } = await replay(t, [answer], { contract, env: { FOO: 'bar', [SHELL_FACTS]: JSON.stringify(facts) } });
  const { cmd, args, opts } = calls[0];
  assert.deepEqual([calls.length, cmd, args], [1, 'pi-bin', piArgs(contract, 'sys', 'openai/gpt-4o')]);
  assert.ok(!args.some((a) => a.includes('do it')) && opts.input.includes('do it'), 'the prompt is on stdin, not in argv');
  assert.ok(opts.input.endsWith(`Return ONLY a JSON object in a \`\`\`json fenced block matching this JSON Schema:\n${JSON.stringify(schema)}`));
  assert.deepEqual([opts.timeoutMs, opts.maxOutputBytes], [123_456, 20 * 654_321]);
  assert.deepEqual({ ...opts.env, [GUARD_CONFIG]: undefined }, { FOO: 'bar', [SHELL_FACTS]: JSON.stringify(facts), PI_CODING_AGENT_DIR: dir, [GUARD_CONFIG]: undefined });
  const guard = JSON.parse(opts.env[GUARD_CONFIG]);
  assert.deepEqual([guard.contract.tools, guard.contract.fs, guard.contract.shell, guard.facts], [contract.tools, contract.fs, contract.shell, facts]);
  assert.equal('facts' in JSON.parse((await replay(t, [answer])).calls[0].opts.env[GUARD_CONFIG]), false);
});
test('tool events are mapped with their PI_TOOLS category, other names as other', T, async (t) => {
  const start = (toolName: string) => ({ type: 'tool_execution_start', toolName, args: { p: toolName } });
  const { events } = await replay(t, [start('read'), start('grep'), start('find'), start('ls'), start('edit'), start('write'), start('bash'), start('fetch'),
    { type: 'tool_execution_end', toolName: 'bash', isError: true, result: { content: [{ type: 'text', text: 'Permission denied' }] } }, answer]);
  assert.deepEqual(pick(events, 'tool_use').map((e) => [e.tool, e.category, e.input]), [
    ['read', 'read', { p: 'read' }], ['grep', 'search', { p: 'grep' }], ['find', 'search', { p: 'find' }], ['ls', 'search', { p: 'ls' }],
    ['edit', 'edit', { p: 'edit' }], ['write', 'write', { p: 'write' }], ['bash', 'shell', { p: 'bash' }], ['fetch', 'other', { p: 'fetch' }]]);
  assert.deepEqual(pick(events, 'tool_result').map((e) => [e.tool, e.isError, /Permission denied/.test(e.text)]), [['bash', true, true]]);
});
test('assistant messages give text when they have it, usage always, one turn each; other roles nothing', T, async (t) => {
  const toolOnly = { type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'read' }], usage, stopReason: 'toolUse' } };
  const user = { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: '```json\n{"x":1}\n```' }], usage } };
  const { result, events } = await replay(t, [user, toolOnly, answer]);
  assert.equal(pick(events, 'text').length, 1);
  assert.deepEqual(pick(events, 'usage').map((e) => [e.inputTokens, e.outputTokens, e.costUsd]), [[13, 5, 0.01], [13, 5, 0.01]]);
  assert.deepEqual(result.usage, { inputTokens: 26, outputTokens: 10, costUsd: 0.02, turns: 2 });
});
test('the output is the JSON of the last assistant message, and none there is not ok', T, async (t) => {
  const earlier = said('```json\n{"summary":"draft"}\n```');
  assert.deepEqual((await replay(t, [earlier, answer])).result.output, { summary: 'done' });
  assert.equal((await replay(t, [earlier, said('All done.')])).result.ok, false);
});
test('non-JSON stdout is ignored and stderr lines become logs', T, async (t) => {
  const { result, events } = await replay(t, ['hello', '{broken', answer], { stderr: ['a warning'] });
  assert.deepEqual([result.ok, result.output, pick(events, 'log').map((e) => e.text)], [true, { summary: 'done' }, ['a warning']]);
});
test('an error or aborted last message fails the run despite exit 0; a recovered one does not', T, async (t) => {
  const error = (await replay(t, [said('', { stopReason: 'error', errorMessage: '429 rate limited' })])).result;
  const aborted = (await replay(t, [said('', { stopReason: 'aborted', errorMessage: 'Request was aborted' })])).result;
  const recovered = (await replay(t, [said('', { stopReason: 'error', errorMessage: '429 rate limited' }), answer])).result;
  assert.deepEqual([error.ok, /429 rate limited/.test(String(error.error))], [false, true]);
  assert.deepEqual([aborted.ok, /Request was aborted/.test(String(aborted.error))], [false, true]);
  assert.deepEqual([recovered.ok, recovered.output], [true, { summary: 'done' }]);
});
test('the driver stops Pi over the cost budget or at three times the turn budget, and names the limit', T, async (t) => {
  const cost = await replay(t, [said('a'), said('b'), answer], { contract: withBudgets({ maxUsd: 0.025, maxTurns: 100 }) });
  const turns = await replay(t, [said('a'), said('b'), answer], { contract: withBudgets({ maxUsd: 100, maxTurns: 1 }) });
  const within = await replay(t, [said('a'), answer], { contract: withBudgets({ maxUsd: 0.025, maxTurns: 1 }) });
  assert.deepEqual([cost.calls[0].aborted, cost.result.ok, /cost|maxUsd/i.test(String(cost.result.error))], [true, false, true]);
  assert.deepEqual([turns.calls[0].aborted, turns.result.ok, /turns|maxTurns/i.test(String(turns.result.error))], [true, false, true]);
  assert.deepEqual([within.calls[0].aborted, within.result.ok], [false, true]);
});
test('probe runs <bin> --version and checks the model and settings, without a model request', T, async (t) => {
  const agentDir = settings(t);
  const probe = (bin: string, model: string | undefined, dir = agentDir) => new PiDriver({ bin, model, agentDir: dir }).probe();
  const [absent, ready, noModel, noKey] = [await probe(join(agentDir, 'no-such-pi'), 'openai/gpt-4o'), await probe(process.execPath, 'openai/gpt-4o'),
    await probe(process.execPath, 'gpt-4o'), await probe(process.execPath, 'openai/gpt-4o', settings(t, {}))];
  assert.deepEqual([absent, ready, noModel, noKey].map((p) => [p.installed, p.authenticated]), [[false, false], [true, true], [true, false], [true, false]]);
  assert.deepEqual([/drivers\.pi\.model/.test(noModel.detail), noKey.detail.includes('There is no key for this provider.')], [true, true]);
});
test('the registry exposes Pi, built from drivers.pi, and accepts an override', (t) => {
  const pi = { bin: 'my-pi', model: 'openai/gpt-4o', agentDir: settings(t) };
  const config = (d: Partial<FactoryConfig['drivers']>): FactoryConfig => ({ ...DEFAULT_CONFIG, drivers: { ...DEFAULT_CONFIG.drivers, pi, ...d } });
  const got = new DriverRegistry(config({})).get('pi'), fake = { name: 'pi' } as unknown as Driver;
  assert.deepEqual([got instanceof PiDriver, got.access?.({}, '/tmp/x').bin], [true, 'my-pi']);
  assert.deepEqual([new DriverRegistry(config({}), { pi: fake }).get('pi') === fake, new DriverRegistry(config({ default: 'pi' })).forRole('developer') instanceof PiDriver,
    new DriverRegistry(config({ perRole: { reviewer: 'pi' } }), { pi: fake }).forRole('reviewer') === fake], [true, true, true]);
});
