import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { request } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest } from '../src/drivers/types.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { buildApp } from '../src/server/main.ts';

const T = { timeout: 90_000 };
const REQUEST = `Add a slugify(text) function to textkit so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n- Given a non-string when slugify is called then it throws a TypeError\n\nNon-goals: transliteration. Constraint: no new dependencies.`;

/** Records every agent's abort signal and working directory, so tests can see which agents were aborted. */
class SpyDriver extends MockDriver {
  readonly calls: { cwd: string; signal: AbortSignal }[] = [];
  override async run(req: DriverRequest) { this.calls.push({ cwd: req.cwd, signal: req.signal }); return super.run(req); }
}

async function harness(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-cancel-')), repo = join(base, 'textkit');
  execFileSync('bash', [join(import.meta.dirname, '..', 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  config.drivers.default = 'manifest';
  const driver = new SpyDriver(25);
  const factory = new Factory(createDeps(config, { mock: driver }));
  factory.boot(); factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  assert.equal(factory.projector.state.setup.status, 'verified');
  const server = buildApp(factory, config);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as { port: number }).port;
  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: string) => new Promise<{ status: number; json: any }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, agent: false, headers: { host: `127.0.0.1:${config.server.port}`, 'content-type': 'application/json', ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; }).on('end', () => resolve({ status: res.statusCode ?? 0, json: data ? JSON.parse(data) : undefined }));
    });
    req.on('error', reject).end(body);
  });
  const token = (await call('GET', '/api/session')).json.token as string;
  const cancel = (runId: string, body?: unknown, tok: string | null = token) => call('POST', `/api/runs/${runId}/cancel`, tok === null ? {} : { 'x-factory-token': tok }, body === undefined ? undefined : JSON.stringify(body));
  return { factory, driver, cancel };
}

/** Submits work and resolves once its run reaches `status` (by default: running with a stage agent in progress). */
async function startedRun(factory: Factory, request = REQUEST, status = 'running') {
  const workId = await factory.submitWork({ title: 'slugify', request, mode: 'request' });
  const until = Date.now() + 30_000;
  for (;;) {
    const runId = factory.projector.state.works[workId]?.runIds[0];
    const run = runId ? factory.projector.state.runs[runId] : undefined;
    if (runId && run?.status === status && (status !== 'running' || run.stages.some((s) => s.status === 'running'))) return { workId, runId };
    if (Date.now() > until) throw new Error(`timed out waiting for a ${status} run`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const events = (f: Factory, runId: string) => f.deps.ledger.stream(runStream(runId));
const typesOf = (f: Factory, runId: string) => events(f, runId).map((e) => e.type);
const statusOf = (f: Factory, runId: string) => f.projector.state.runs[runId]?.status as string | undefined;
const cancelled = (f: Factory, runId: string) => events(f, runId).filter((e) => e.type === 'run.cancelled');

test('cancelling a running run aborts its agent, records run.cancelled by the user and stops the pipeline (AC1, AC3, AC4, AC12)', T, async (t) => {
  const { factory, driver, cancel } = await harness(t);
  const { workId, runId } = await startedRun(factory);
  const res = await cancel(runId, { reason: 'wrong approach' });
  await factory.idle(30_000);
  assert.deepEqual([res.status, res.json], [200, { ok: true, runId }]);
  assert.ok(driver.calls.some((c) => c.cwd.includes(runId) && c.signal.aborted), 'the active stage agent was aborted');
  const all = events(factory, runId), at = all.findIndex((e) => e.type === 'run.cancelled');
  assert.deepEqual([all[at]?.actor, (all[at]?.payload as { reason?: string })?.reason], ['user', 'wrong approach']);
  assert.deepEqual(all.slice(at + 1).map((e) => e.type).filter((x) => ['stage.started', 'stage.completed', 'gate.evaluated', 'run.completed', 'run.integrated'].includes(x)), []);
  assert.deepEqual([typesOf(factory, runId).includes('run.abandoned'), statusOf(factory, runId)], [false, 'cancelled']);
  const work = factory.projector.state.works[workId];
  assert.equal(work.status, 'failed'); assert.ok(work.messages.some((m) => /Cancelled by the operator/.test(m.text) && m.text.includes('wrong approach')), JSON.stringify(work.messages.at(-1)));
});

test('cancelling a run awaiting PR approval cancels it and a later approval opens no PR (AC2)', T, async (t) => {
  const { factory, cancel } = await harness(t);
  const m = factory.manifest()!;
  factory.manifest = () => ({ ...m, permissions: { ...m.permissions, push: true } });
  const { runId } = await startedRun(factory, REQUEST, 'awaiting-approval');
  const res = await cancel(runId);
  try { factory.approvePr(runId, true); } catch { /* no pending approval is fine */ }
  await factory.idle(30_000);
  assert.deepEqual([res.status, res.json], [200, { ok: true, runId }]);
  assert.deepEqual([cancelled(factory, runId)[0]?.actor, statusOf(factory, runId)], ['user', 'cancelled']);
  assert.deepEqual(typesOf(factory, runId).filter((x) => /^(run\.approved|integration\.)/.test(x)), []);
});

test('cancelling with an empty body or {} records no reason and still tells the Supervisor (AC5)', T, async (t) => {
  const { factory, cancel } = await harness(t);
  const [first, second] = [await startedRun(factory), await startedRun(factory)];
  const replies = [await cancel(first.runId), await cancel(second.runId, {})];
  await factory.idle(30_000);
  assert.deepEqual(replies.map((r) => r.status), [200, 200]);
  assert.deepEqual([first, second].map(({ runId }) => [cancelled(factory, runId)[0]?.actor, Boolean((cancelled(factory, runId)[0]?.payload as { reason?: string })?.reason)]), [['user', false], ['user', false]]);
  assert.ok([first, second].every(({ workId }) => factory.projector.state.works[workId].messages.some((m) => /Cancelled by the operator/.test(m.text))));
});

test('cancel of a completed, halted, failed or unknown run is a 409 and writes nothing (AC6)', T, async (t) => {
  const { factory, cancel } = await harness(t);
  const [done, halted] = [await startedRun(factory), await startedRun(factory, `${REQUEST}\n[simulate-breakout]`)];
  await factory.idle(30_000);
  factory.deps.ledger.append({ stream: runStream('run_failedfixture'), type: 'run.started', actor: 'factory', payload: { workId: done.workId, stages: [] } });
  factory.deps.ledger.append({ stream: runStream('run_failedfixture'), type: 'run.abandoned', actor: 'factory', payload: { reason: 'factory restarted during run' } });
  assert.deepEqual([statusOf(factory, done.runId), statusOf(factory, halted.runId), statusOf(factory, 'run_failedfixture')], ['completed', 'halted', 'failed']);
  const before = factory.deps.ledger.all().length;
  const replies = [await cancel(done.runId), await cancel(halted.runId), await cancel('run_failedfixture'), await cancel('run_doesnotexist')];
  assert.deepEqual(replies.map((r) => [r.status, typeof r.json?.error]), Array(4).fill([409, 'string']));
  assert.equal(factory.deps.ledger.all().length, before);
});

test('two concurrent cancels: one 200, one 409, exactly one run.cancelled; a cancelled run cannot be cancelled again (AC6, AC7)', T, async (t) => {
  const { factory, cancel } = await harness(t);
  const { runId } = await startedRun(factory);
  const replies = await Promise.all([cancel(runId, { reason: 'a' }), cancel(runId, { reason: 'b' })]);
  await factory.idle(30_000);
  const again = await cancel(runId);
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual([cancelled(factory, runId).length, again.status], [1, 409]);
});

test('missing or wrong token is 403, a 501-character reason is 400, and the run keeps running; exactly 500 characters cancels (AC8, AC9, AC10)', T, async (t) => {
  const { factory, cancel } = await harness(t);
  const { runId } = await startedRun(factory);
  const rejected = [await cancel(runId, {}, null), await cancel(runId, {}, 'not-the-token'), await cancel(runId, { reason: 'x'.repeat(501) })];
  const afterRejects = [cancelled(factory, runId).length, statusOf(factory, runId)];
  const atLimit = await cancel(runId, { reason: 'y'.repeat(500) });
  await factory.idle(30_000);
  assert.deepEqual(rejected.map((r) => [r.status, typeof r.json?.error]), [[403, 'string'], [403, 'string'], [400, 'string']]);
  assert.deepEqual(afterRejects, [0, 'running']);
  assert.deepEqual([atLimit.status, cancelled(factory, runId).length, statusOf(factory, runId)], [200, 1, 'cancelled']);
});

test('cancelling one run leaves other active runs and their agents alone (AC11)', T, async (t) => {
  const { factory, driver, cancel } = await harness(t);
  const [victim, other] = [await startedRun(factory), await startedRun(factory)];
  const res = await cancel(victim.runId, { reason: 'only this one' });
  await factory.idle(30_000);
  assert.deepEqual([res.status, statusOf(factory, victim.runId), statusOf(factory, other.runId)], [200, 'cancelled', 'completed']);
  assert.ok(!typesOf(factory, other.runId).some((x) => x === 'run.cancelled' || x === 'run.abandoned'));
  assert.ok(driver.calls.filter((c) => c.cwd.includes(other.runId)).every((c) => !c.signal.aborted));
});
