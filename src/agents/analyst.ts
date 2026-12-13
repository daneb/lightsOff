import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { newId } from '../core/canonical.ts';
import { newSpanId, newTraceId } from '../core/telemetry.ts';
import { contractFor } from '../contracts/roles.ts';
import { EnvironmentManifest, type AnalystExtraction, type RepoSpec } from '../contracts/schemas.ts';
import { exec, execShell } from '../sandbox/exec.ts';
import { testEnv } from '../sandbox/env.ts';
import { redactSecrets } from '../safety/scanners.ts';
import { createWorktree, defaultBranch, detectProfile, ensureMirror, isRemote, removeWorktree, trackedFiles } from '../sandbox/workspace.ts';
import type { FactoryDeps } from './deps.ts';
import { runAgent } from './runtime.ts';

/**
 * The Analyst runs factory setup: a short structured interview, then probes that verify
 * every claim. Nothing is "factory-ready" until a probe has proven it.
 */
export const STREAM = 'env';

export const INTERVIEW = [
  { key: 'driver', question: 'Which AI driver should the factory use: **Claude Code** (enterprise) or **GitHub Copilot** (enterprise)? Have you already signed in with SSO on this machine? (Say "mock" to try the factory without an LLM.)' },
  { key: 'repos', question: 'Where can I find the repositories? Give local paths or git URLs, one per line. I clone them into a factory-owned mirror and never touch your checkout.' },
  { key: 'access', question: 'How does this machine authenticate to your git host (gh CLI, SSH agent, credential helper)? May the factory **push branches** and **open draft PRs**, or should it stay local-only? Don\'t paste tokens: I only record *how* access works.' },
  { key: 'guardrails', question: 'Any guard rails? Max changed lines per PR (default 200), a branch prefix (default `factory/`), and any paths agents must never touch.' },
] as const;

export type DraftManifest = {
  driver: { name: 'claude-code' | 'copilot' | 'mock'; ssoConfirmed: boolean; model?: string };
  repos: RepoSpec[];
  credentials: EnvironmentManifest['credentials'];
  permissions: EnvironmentManifest['permissions'];
  constraints: EnvironmentManifest['constraints'];
  notes: string[];
};

export function emptyDraft(deps: FactoryDeps): DraftManifest {
  return {
    driver: { name: 'mock', ssoConfirmed: false },
    repos: [],
    credentials: [],
    permissions: { push: deps.config.integration.push, openPr: deps.config.integration.openPr, branchPrefix: deps.config.integration.branchPrefix },
    constraints: { maxChangedLines: deps.config.budgets.maxChangedLines, maxFiles: deps.config.budgets.maxFiles },
    notes: [],
  };
}

export function currentDraft(deps: FactoryDeps): { draft: DraftManifest; step: number } {
  let draft = emptyDraft(deps);
  let step = 0;
  for (const ev of deps.ledger.stream(STREAM)) {
    if (ev.type === 'env.manifest.drafted') draft = ev.payload.draft as DraftManifest;
    if (ev.type === 'env.session.started') step = 0;
    if (ev.type === 'env.step') step = Number(ev.payload.step);
  }
  return { draft, step };
}

function say(deps: FactoryDeps, text: string) {
  deps.ledger.append({ stream: STREAM, type: 'env.message', actor: 'agent:analyst', payload: { from: 'analyst', text } });
}

export function startSetup(deps: FactoryDeps): void {
  deps.ledger.append({ stream: STREAM, type: 'env.session.started', actor: 'user', payload: { sessionId: newId('setup') } });
  say(deps, 'I\'m the **Analyst**. Before any agent touches code, I need a verified picture of your environment: driver, repos, access and guard rails. Every answer and every probe is written to the immutable ledger. Secrets are never stored, only references to them.');
  say(deps, INTERVIEW[0].question);
  deps.ledger.append({ stream: STREAM, type: 'env.step', actor: 'factory', payload: { step: 0 } });
}

const repoId = (location: string) =>
  location.replace(/\.git$/, '').split(/[/:]/).filter(Boolean).slice(-2).join('-').replace(/[^\w.-]/g, '-').toLowerCase() || newId('repo');

function applyExtraction(draft: DraftManifest, x: AnalystExtraction): DraftManifest {
  const d: DraftManifest = structuredClone(draft);
  if (x.driver) d.driver.name = x.driver;
  if (x.ssoConfirmed !== undefined) d.driver.ssoConfirmed = x.ssoConfirmed;
  for (const loc of x.repoLocations ?? []) {
    const location = isRemote(loc) ? loc : resolve(loc.replace(/^~/, process.env.HOME ?? '~'));
    if (!d.repos.some((r) => r.location === location)) d.repos.push({ id: repoId(location), name: repoId(location), location, testCommand: x.testCommand });
  }
  for (const c of x.credentials ?? []) if (!d.credentials.some((e) => e.kind === c.kind && e.ref === c.ref)) d.credentials.push({ id: newId('cred'), ...c });
  if (x.push !== undefined) d.permissions.push = x.push;
  if (x.openPr) d.permissions.openPr = x.openPr;
  if (x.branchPrefix) d.permissions.branchPrefix = x.branchPrefix;
  if (x.maxChangedLines) d.constraints.maxChangedLines = x.maxChangedLines;
  if (x.protectedPaths?.length) for (const r of d.repos) r.protectedPaths = [...new Set([...(r.protectedPaths ?? []), ...x.protectedPaths])];
  if (x.notes?.length) d.notes.push(...x.notes);
  return d;
}

export async function answer(deps: FactoryDeps, rawText: string): Promise<void> {
  const { text, redacted } = redactSecrets(rawText);
  deps.ledger.append({ stream: STREAM, type: 'env.message', actor: 'user', payload: { from: 'user', text, redactedSecrets: redacted } });
  const { draft, step } = currentDraft(deps);
  const q = INTERVIEW[Math.min(step, INTERVIEW.length - 1)];
  const trace = { traceId: newTraceId(), spanId: newSpanId() };

  const out = await runAgent<AnalystExtraction>(deps, {
    contract: contractFor('analyst', { config: deps.config }),
    stream: STREAM,
    stageId: newId('an'),
    trace,
    task: `Extract environment facts from the user's answer to: "${q.question}". Only include facts the user stated.`,
    artifacts: { 'user-answer': text },
    hints: { answer: text },
    issuedFor: {},
  });
  if (!out.ok || !out.output) {
    say(deps, `I couldn't parse that (${out.error}). Could you rephrase?`);
    return;
  }
  if (out.output.secretDetected || redacted) {
    say(deps, '⚠️ That looked like a **secret value**. I redacted it before it reached the ledger. Please don\'t paste credentials. Tell me *how* access works instead (e.g. "gh CLI is logged in", "ssh-agent").');
  }
  const next = applyExtraction(draft, out.output);
  deps.ledger.append({ stream: STREAM, type: 'env.manifest.drafted', actor: 'agent:analyst', payload: { draft: next } });

  // Follow-ups when this step is still unanswered.
  if (q.key === 'driver' && !out.output.driver) return say(deps, 'Which driver: Claude Code, Copilot, or mock?');
  if (q.key === 'repos' && next.repos.length === 0) return say(deps, 'I didn\'t catch a repo path or URL. Please give one per line.');

  const nextStep = step + 1;
  deps.ledger.append({ stream: STREAM, type: 'env.step', actor: 'factory', payload: { step: nextStep } });
  if (nextStep < INTERVIEW.length) return say(deps, INTERVIEW[nextStep].question);
  say(deps, 'Thanks, that\'s everything I need. I\'m running **probes** now: driver SSO, repo access, mirror clone, stack detection and a baseline test run on a clean worktree.');
  await verify(deps);
}

export function editDraft(deps: FactoryDeps, draft: DraftManifest): void {
  deps.ledger.append({ stream: STREAM, type: 'env.manifest.drafted', actor: 'user', payload: { draft } });
}

interface Probe {
  id: string;
  target: string;
  ok: boolean;
  required: boolean;
  detail: string;
  data?: Record<string, unknown>;
}

function recordProbe(deps: FactoryDeps, p: Probe): Probe {
  deps.ledger.append({ stream: STREAM, type: 'env.probe.result', actor: 'factory:probe', payload: { ...p } });
  return p;
}

/** Deterministic verification of every manifest claim. */
export async function verify(deps: FactoryDeps): Promise<boolean> {
  const { draft } = currentDraft(deps);
  deps.ledger.append({ stream: STREAM, type: 'env.probe.started', actor: 'factory:probe', payload: { repos: draft.repos.length } });
  const probes: Probe[] = [];

  const driver = deps.drivers.get(draft.driver.name);
  const dp = await driver.probe();
  const driverOk = dp.installed && (dp.authenticated || draft.driver.ssoConfirmed);
  probes.push(recordProbe(deps, { id: 'driver', target: draft.driver.name, ok: driverOk, required: true, detail: dp.authenticated ? dp.detail : `${dp.detail}${draft.driver.ssoConfirmed ? ' (SSO attested by user)' : ''}`, data: { version: dp.version } }));

  if (draft.permissions.push || draft.permissions.openPr !== 'none') {
    const gh = await exec('gh', ['auth', 'status'], { cwd: process.cwd(), timeoutMs: 20_000, env: testEnv() });
    probes.push(recordProbe(deps, { id: 'gh-cli', target: 'github', ok: gh.code === 0, required: draft.permissions.openPr !== 'none', detail: gh.code === 0 ? 'gh authenticated' : 'gh not authenticated: run `gh auth login` (SSO) or disable PR opening' }));
  }

  const verifiedRepos: RepoSpec[] = [];
  for (const repo of draft.repos) {
    const reach = isRemote(repo.location)
      ? await exec('git', ['ls-remote', '--heads', repo.location], { cwd: process.cwd(), timeoutMs: 30_000, env: { ...testEnv(), GIT_TERMINAL_PROMPT: '0' } })
      : await exec('git', ['-C', repo.location, 'rev-parse', '--git-dir'], { cwd: process.cwd(), timeoutMs: 10_000 });
    const reachable = reach.code === 0 && (isRemote(repo.location) || existsSync(repo.location));
    probes.push(recordProbe(deps, { id: 'repo-access', target: repo.id, ok: reachable, required: true, detail: reachable ? 'reachable' : (reach.stderr || 'not a git repository').trim().slice(0, 300) }));
    if (!reachable) continue;
    try {
      const mirror = await ensureMirror(deps.config.home, repo.id, repo.location);
      const branch = repo.defaultBranch ?? (await defaultBranch(mirror));
      const dir = join(deps.config.home, 'baseline', `${repo.id}-${Date.now()}`);
      await createWorktree(mirror, dir, null, branch);
      const files = await trackedFiles(dir);
      const profile = detectProfile(dir, files);
      const enriched: RepoSpec = {
        ...repo,
        defaultBranch: branch,
        testCommand: repo.testCommand ?? profile.testCommand,
        lintCommand: repo.lintCommand ?? profile.lintCommand,
        installCommand: repo.installCommand ?? profile.installCommand,
        sourceGlobs: repo.sourceGlobs ?? profile.sourceGlobs,
        testGlobs: repo.testGlobs ?? profile.testGlobs,
      };
      probes.push(recordProbe(deps, { id: 'repo-profile', target: repo.id, ok: !!enriched.testCommand, required: true, detail: enriched.testCommand ? `${profile.stack.join('+') || 'unknown stack'}; ${files.length} files; test: \`${enriched.testCommand}\`` : 'no test command detected: set one in the manifest', data: { ...profile, defaultBranch: branch } }));
      if (enriched.testCommand) {
        if (enriched.installCommand) {
          const inst = await execShell(enriched.installCommand, { cwd: dir, env: testEnv(), timeoutMs: 600_000 });
          probes.push(recordProbe(deps, { id: 'repo-install', target: repo.id, ok: inst.code === 0, required: true, detail: inst.code === 0 ? `\`${enriched.installCommand}\` ok` : (inst.stderr || inst.stdout).slice(-400) }));
        }
        const t = await execShell(enriched.testCommand, { cwd: dir, env: testEnv(), timeoutMs: deps.config.budgets.stageTimeoutMs });
        const green = t.code === 0;
        probes.push(recordProbe(deps, { id: 'baseline-tests', target: repo.id, ok: green, required: true, detail: green ? `baseline green in ${t.durationMs}ms` : `baseline failing (exit ${t.code}): the factory needs a green baseline. ${(t.stdout + t.stderr).slice(-300)}` }));
        if (green) verifiedRepos.push(enriched);
      }
      await removeWorktree(mirror, dir);
    } catch (err) {
      probes.push(recordProbe(deps, { id: 'repo-mirror', target: repo.id, ok: false, required: true, detail: String(err).slice(0, 400) }));
    } finally {
      rmSync(join(deps.config.home, 'baseline'), { recursive: true, force: true });
    }
  }

  const failed = probes.filter((p) => p.required && !p.ok);
  const manifest = { ...draft, repos: draft.repos.map((r) => verifiedRepos.find((v) => v.id === r.id) ?? r) };
  if (failed.length === 0 && verifiedRepos.length > 0) {
    const parsed = EnvironmentManifest.parse(manifest);
    deps.ledger.append({ stream: STREAM, type: 'env.manifest.verified', actor: 'agent:analyst', payload: { manifest: parsed, verifiedRepos: verifiedRepos.map((r) => r.id) } });
    deps.drivers.manifestDriver = parsed.driver.name;
    say(deps, `✅ **Landscape verified.** ${verifiedRepos.length} repo(s) are factory-ready with green baselines, using driver **${parsed.driver.name}**. Head to **Work** to submit a spec.`);
    return true;
  }
  deps.ledger.append({ stream: STREAM, type: 'env.manifest.blocked', actor: 'agent:analyst', payload: { failed: failed.map((f) => ({ id: f.id, target: f.target, detail: f.detail })) } });
  say(deps, `❌ **Not ready yet.** ${failed.length} required probe(s) failed:\n${failed.map((f) => `- **${f.id}** (${f.target}): ${f.detail}`).join('\n')}\n\nFix these, edit the manifest if needed, and re-run verification.`);
  return false;
}

export function verifiedManifest(deps: FactoryDeps): EnvironmentManifest | undefined {
  let m: EnvironmentManifest | undefined;
  for (const ev of deps.ledger.stream(STREAM)) {
    if (ev.type === 'env.manifest.verified') m = ev.payload.manifest as EnvironmentManifest;
  }
  return m;
}
