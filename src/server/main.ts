import { createServer, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomToken } from '../core/canonical.ts';
import { loadConfig, type FactoryConfig } from '../core/config.ts';
import type { LedgerEvent } from '../core/ledger.ts';
import { validateIntervention } from '../core/interventions.ts';
import { createDeps } from '../agents/deps.ts';
import { anyReachable } from '../agents/online.ts';
import { keepAwake } from '../agents/keep-awake.ts';
import { Factory } from '../agents/orchestrator.ts';
import { Picker } from '../agents/picker-loop.ts';
import { SleepWatch } from '../agents/sleep-watch.ts';
import { INTERVIEW } from '../agents/analyst.ts';
import type { WorkKind } from '../agents/supervisor.ts';
import { contractFor, ROLES } from '../contracts/roles.ts';
import { PLAYBOOKS } from '../contracts/playbooks.ts';
import { readJson, Router, sendJson, serveStatic } from './http.ts';
import { acquireLock, FactoryLockedError } from '../core/lock.ts';
import { listBacklog, triageBacklog } from '../agents/backlog.ts';
import { pickerStatus, switchPicker } from '../agents/picker-status.ts';
import { unfinishedWork } from '../agents/picker.ts';
import { readIssue, type Gh, type IssueRequest } from '../agents/issues.ts';
import { githubRepo } from '../safety/merge-policy.ts';
import { exec } from '../sandbox/exec.ts';
import { sandboxState } from '../sandbox/sandbox.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const ghAtRoot: Gh = async (args) => {
  const r = await exec('gh', args, { cwd: ROOT, timeoutMs: 30_000 });
  return { code: r.code ?? -1, stdout: r.stdout, stderr: r.stderr };
};

export interface AppOptions {
  readIssue?: (gh: Gh, repo: string, ref: string) => Promise<IssueRequest>;
  gh?: Gh;
}

const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

/** The kind of work a person asked for: left out (undefined, null or '') or exactly `tests-only`. */
function workKindFrom(b: Record<string, unknown>): {} | { kind: WorkKind } {
  if (b.kind === undefined || b.kind === null || b.kind === '') return {};
  if (b.kind === 'tests-only') return { kind: 'tests-only' };
  throw httpError(400, '`kind` must be `tests-only` or left out');
}

export function buildApp(factory: Factory, config: FactoryConfig, opts: AppOptions = {}) {
  const token = randomToken(24);
  const sse = new Set<ServerResponse>();
  const { ledger, blobs } = factory.deps;

  ledger.subscribe((e: LedgerEvent) => {
    const data = `id: ${e.seq}\nevent: ledger\ndata: ${JSON.stringify(e)}\n\n`;
    for (const res of sse) res.write(data);
  });
  setInterval(() => { for (const res of sse) res.write(': keepalive\n\n'); }, 15_000).unref();

  /**
   * Agent work runs after the HTTP response. A failure there must never take the server down:
   * log it, record it, and tell the user in the conversation they were in.
   */
  const background = (label: string, work: () => Promise<unknown>, tell?: { stream: string; type: string; from: string }) => {
    work().catch((err: unknown) => {
      const message = String((err as Error)?.message ?? err);
      console.error(`[lightsOff] ${label} failed:`, err);
      try {
        ledger.append({ stream: 'factory', type: 'factory.error', actor: 'factory', payload: { label, message } });
        if (tell) ledger.append({ stream: tell.stream, type: tell.type, actor: 'factory', payload: { from: tell.from, text: `⚠️ Something went wrong (${label}): ${message}. Nothing was lost; try again.` } });
      } catch { /* the ledger itself may be the problem; the console has it */ }
    });
  };
  const setupTell = { stream: 'env', type: 'env.message', from: 'analyst' };
  const workTell = (id: string) => ({ stream: `work:${id}`, type: 'work.message', from: 'supervisor' });

  const r = new Router();
  r.on('GET', '/api/session', () => ({ token, readOnly: factory.readOnly }));
  r.on('GET', '/api/state', () => ({ ...factory.projector.state, readOnly: factory.readOnly, quotaHold: factory.quotaHold, quotaHoldKind: factory.quotaHoldKind, interview: INTERVIEW.map((q) => q.question), config: { budgets: config.budgets, pipeline: config.pipeline, integration: config.integration, drivers: { default: config.drivers.default, perRole: config.drivers.perRole }, sandbox: config.sandbox, protectedPaths: config.protectedPaths }, picker: pickerStatus(factory, config) }));
  r.on('GET', '/api/ledger', (req) => {
    const url = new URL(req.url!, 'http://x');
    const after = Number(url.searchParams.get('after') ?? 0);
    const stream = url.searchParams.get('stream');
    if (stream) return stream.endsWith('*') ? ledger.streamPrefix(stream.slice(0, -1)) : ledger.stream(stream);
    return after ? ledger.all(after, 500) : ledger.recent(Number(url.searchParams.get('limit') ?? 300));
  });
  r.on('GET', '/api/ledger/verify', () => ledger.verifyChain());
  r.on('GET', '/api/blobs/:hash', (_req, _res, p) => ({ hash: p.hash, content: blobs.get(p.hash) }));
  const gh = async (args: string[]) => {
    const res = await exec('gh', args, { cwd: process.cwd(), timeoutMs: 30_000 });
    return { ...res, code: res.code ?? -1 };
  };
  r.on('GET', '/api/backlog/:repoId', (_q, _s, p) => listBacklog(gh, factory.manifest()?.repos, p.repoId));
  r.on('POST', '/api/backlog/:repoId/triage', (_q, _s, p, b) => triageBacklog(factory.deps, gh, factory.manifest()?.repos, p.repoId, { limit: b?.limit, readOnly: factory.readOnly }));
  r.on('POST', '/api/picker/pause', () => { switchPicker(factory, false); return { ok: true }; });
  r.on('POST', '/api/picker/resume', () => { switchPicker(factory, true); return { ok: true }; });
  r.on('GET', '/api/roles', () => ROLES.map((role) => ({ role, contract: contractFor(role, { config }), playbook: PLAYBOOKS[role] })));

  r.on('POST', '/api/setup/start', () => { factory.startSetup(); return { ok: true }; });
  r.on('POST', '/api/setup/answer', (_q, _s, _p, b) => { background('setup answer', () => factory.setupAnswer(String(b.text ?? '')), setupTell); return { ok: true }; });
  r.on('POST', '/api/setup/draft', (_q, _s, _p, b) => { factory.editDraft(b.draft); return { ok: true }; });
  r.on('POST', '/api/setup/repos', (_q, _s, _p, b) => {
    const added = factory.addRepo({ location: String(b.location ?? ''), testCommand: b.testCommand ? String(b.testCommand) : undefined });
    background('verification', () => factory.verify(), setupTell);
    return added;
  });
  r.on('POST', '/api/setup/repos/:id/remove', (_q, _s, p) => {
    const left = factory.removeRepo(p.id);
    if (left > 0) background('verification', () => factory.verify(), setupTell);
    return { ok: true, remaining: left };
  });
  r.on('POST', '/api/setup/verify', () => { background('verification', () => factory.verify(), setupTell); return { ok: true }; });

  r.on('POST', '/api/work', async (_q, _s, _p, b) => {
    const kind = workKindFrom(b);
    return { id: await factory.submitWork({ title: String(b.title ?? 'Untitled'), request: String(b.request ?? ''), repoId: b.repoId || undefined, mode: b.mode === 'spec' ? 'spec' : 'request', grants: Array.isArray(b.grants) ? b.grants.map(String) : [], ...kind }) };
  });
  r.on('POST', '/api/work/from-issue', async (_q, _s, _p, b) => {
    const kind = workKindFrom(b);
    const repo = factory.manifest()?.repos.find((x) => x.id === b.repoId);
    if (!repo) throw httpError(404, `unknown repo ${String(b.repoId)}`);
    const ownerName = githubRepo(repo.location);
    if (!ownerName) throw httpError(400, `repo ${repo.id} is not a GitHub remote`);
    const ref = typeof b.issue === 'string' ? b.issue.trim() : '';
    if (!ref) throw httpError(400, '`issue` is required');
    const { title, request, issue } = await (opts.readIssue ?? readIssue)(opts.gh ?? ghAtRoot, ownerName, ref);
    // No `await` between this check and `submitWork`, so two requests at the same moment can't both pass it.
    const existing = unfinishedWork(factory.projector.state.works, repo.id, issue.number);
    if (existing) throw httpError(409, `issue #${issue.number} already has unfinished work: ${existing}`);
    return { id: await factory.submitWork({ title, request, repoId: repo.id, mode: 'spec', issue, ...kind }) };
  });
  r.on('POST', '/api/work/:id/reply', (_q, _s, p, b) => { background('reply', () => factory.reply(p.id, String(b.text ?? '')), workTell(p.id)); return { ok: true }; });
  r.on('POST', '/api/work/:id/draft-spec', (_q, _s, p) => { background('spec draft', () => factory.draftSpec(p.id), workTell(p.id)); return { ok: true }; });
  r.on('POST', '/api/work/:id/accept-spec', (_q, _s, p) => { background('accept spec', () => factory.acceptSpec(p.id), workTell(p.id)); return { ok: true }; });
  r.on('POST', '/api/work/:id/approve', (_q, _s, p) => { factory.approvePlan(p.id); return { ok: true }; });
  r.on('POST', '/api/work/:id/decline', (_q, _s, p) => factory.declinePlan(p.id));
  r.on('POST', '/api/work/:id/approve-split', (_q, _s, p) => { factory.approveSplit(p.id); return { ok: true }; });
  r.on('POST', '/api/work/:id/decline-split', (_q, _s, p) => factory.declineSplit(p.id));
  r.on('POST', '/api/runs/:id/approve-pr', (_q, _s, p, b) => { factory.approvePr(p.id, b.ok !== false); return { ok: true }; });
  r.on('POST', '/api/runs/:id/cancel', (_q, _s, p, b) => factory.cancelRun(p.id, b?.reason));
  r.on('POST', '/api/runs/:id/approve-design', (_q, _s, p, b) => { factory.approveDesign(p.id, b.ok !== false); return { ok: true }; });
  r.on('POST', '/api/runs/:id/resume', (_q, _s, p) => factory.resumeRun(p.id));
  r.on('POST', '/api/runs/:id/accept-packages', (_q, _s, p) => factory.acceptPackages(p.id));
  r.on('GET', '/api/runs/:id/assessment', (_q, _s, p) => {
    const run = factory.projector.state.runs[p.id];
    if (!run) throw httpError(404, `unknown run ${p.id}`);
    if (!run.assessment) throw httpError(404, `run ${p.id} has no assessment yet`);
    return run.assessment;
  });
  r.on('POST', '/api/runs/:id/assessment', (_q, _s, p) => factory.assessRun(p.id));
  r.on('POST', '/api/interventions', (_q, _s, _p, b) => {
    const result = validateIntervention(b, { state: factory.projector.state, manifest: factory.manifest(), runEvents: (runId) => ledger.stream(`run:${runId}`) });
    if (!result.ok) throw httpError(result.status, result.error);
    return { seq: ledger.append({ stream: 'factory', type: 'operator.intervention', actor: 'user', payload: result.payload }).seq };
  });
  r.on('POST', '/api/quota/release', () => ({ released: factory.releaseQuotaHold() }));
  r.on('POST', '/api/runs/:id/acknowledge', (_q, _s, p, b) => { factory.acknowledge(p.id, String(b.note ?? 'acknowledged')); return { ok: true }; });

  const allowedHosts = new Set([`127.0.0.1:${config.server.port}`, `localhost:${config.server.port}`]);

  return createServer(async (req, res) => {
    try {
      // DNS-rebinding guard: only answer to localhost host headers.
      if (!allowedHosts.has(String(req.headers.host))) return sendJson(res, 421, { error: 'misdirected request' });
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/api/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(`event: hello\ndata: ${JSON.stringify(ledger.head)}\n\n`);
        sse.add(res);
        req.on('close', () => sse.delete(res));
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        const m = r.match(req.method ?? 'GET', url.pathname);
        if (!m) return sendJson(res, 404, { error: 'not found' });
        if (req.method !== 'GET' && req.headers['x-factory-token'] !== token) return sendJson(res, 403, { error: 'missing or invalid x-factory-token' });
        const body = req.method === 'GET' ? {} : await readJson(req);
        const result = await m.handler(req, res, m.params, body);
        if (!res.headersSent) sendJson(res, 200, result ?? { ok: true });
        return;
      }
      if (!serveStatic(join(ROOT, 'web', 'dist'), url.pathname, res)) {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('lightsOff API is running. Build the UI with `pnpm build:web`, or run `pnpm dev:web` for the dev server.');
      }
    } catch (err: any) {
      if (!res.headersSent) sendJson(res, err?.status ?? 500, { error: String(err?.message ?? err) });
    }
  });
}

if (import.meta.main) {
  const config = loadConfig(ROOT);
  try {
    acquireLock(config.home);
  } catch (err) {
    if (!(err instanceof FactoryLockedError)) throw err;
    console.error(`\n  lightsOff is already running: ${err.message}\n`);
    process.exit(1);
  }
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => process.exit(0));
  process.on('unhandledRejection', (err) => console.error('[lightsOff] unhandled rejection (server kept running):', err));
  const deps = createDeps(config);
  deps.online = () => anyReachable();
  deps.sleep = new SleepWatch().start();
  const factory = new Factory(deps);
  const { chainOk } = factory.boot();
  keepAwake(factory);
  const server = buildApp(factory, config);
  server.on('error', (err: NodeJS.ErrnoException) => {
    console.error(err.code === 'EADDRINUSE' ? `\n  Port ${config.server.port} is in use by another program. Set FACTORY_PORT to use a different one.\n` : err);
    process.exit(1);
  });
  server.listen(config.server.port, config.server.host, () => {
    new Picker(factory, config, { gh: ghAtRoot }).start();
    const head = factory.deps.ledger.head;
    console.log(`\n  lightsOff dark factory  →  http://${config.server.host}:${config.server.port}`);
    console.log(`  ledger: ${config.home}/ledger.db  (${head.seq} events, head ${head.hash.slice(0, 12)}…, chain ${chainOk ? 'intact' : 'BROKEN: read-only'})`);
    void sandboxState(config).then((s) => console.log(`  sandbox: ${s.ok ? s.detail : `MISSING. ${s.detail}`}\n`));
  });
}
