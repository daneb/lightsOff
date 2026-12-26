import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { newId, canonicalJson } from '../core/canonical.ts';
import { newSpanId, newTraceId } from '../core/telemetry.ts';
import { contractFor } from '../contracts/roles.ts';
import { namesDriver } from '../contracts/driver-name.ts';
import { isFileCommand } from '../contracts/test-file.ts';
import { EnvironmentManifest, type AnalystExtraction, type RepoSpec } from '../contracts/schemas.ts';
import { exec } from '../sandbox/exec.ts';
import { testEnv } from '../sandbox/env.ts';
import { runRepoCommand } from '../sandbox/runs.ts';
import { sandboxState } from '../sandbox/sandbox.ts';
import { redactSecrets } from '../safety/scanners.ts';
import { createWorktree, defaultBranch, detectProfile, ensureMirror, isRemote, removeWorktree, trackedFiles } from '../sandbox/workspace.ts';
import type { FactoryDeps } from './deps.ts';
import { probeHint } from './probe-hints.ts';
import { checkRepoLocation, repoKey } from './repo-location.ts';
import { runAgent } from './runtime.ts';
import type { Shadow } from './shadow.ts';
import { shadowConnections } from './shadow-network.ts';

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

const normalizeLocation = (loc: string) => (isRemote(loc) ? loc : resolve(loc.replace(/^~/, process.env.HOME ?? '~')));

/** A repo id that's unique within the draft (two repos can share their last path segments). */
function uniqueRepoId(repos: RepoSpec[], location: string): string {
  const base = repoId(location);
  let id = base;
  for (let n = 2; repos.some((r) => r.id === id); n++) id = `${base}-${n}`;
  return id;
}

type Rejected = { location: string; error: string };

const skippedLines = (rejected: Rejected[]) => rejected.map((r) => `Skipped \`${r.location}\`: ${r.error}`).join('\n');

/**
 * Whether the user's own words choose this driver. Switching away from mock starts spending money, so an
 * extraction alone isn't enough: during the interview only the driver question sets it, and afterwards the
 * message must name the driver outside any path or URL.
 */
const choosesDriver = (name: DraftManifest['driver']['name'], text: string, step: number) =>
  step === 0 || (step >= INTERVIEW.length && namesDriver(text, name));

function applyExtraction(draft: DraftManifest, x: AnalystExtraction): { draft: DraftManifest; rejected: Rejected[] } {
  const d: DraftManifest = structuredClone(draft);
  const rejected: Rejected[] = [];
  if (x.driver) d.driver.name = x.driver;
  if (x.ssoConfirmed !== undefined) d.driver.ssoConfirmed = x.ssoConfirmed;
  for (const loc of x.repoLocations ?? []) {
    const checked = checkRepoLocation(loc);
    if (!checked.ok) { rejected.push({ location: loc.trim(), error: checked.error }); continue; }
    const location = normalizeLocation(checked.location);
    if (!d.repos.some((r) => repoKey(r.location) === repoKey(location))) { const id = uniqueRepoId(d.repos, location); d.repos.push({ id, name: id, location, testCommand: x.testCommand, testFileCommand: x.testFileCommand }); }
  }
  for (const c of x.credentials ?? []) if (!d.credentials.some((e) => e.kind === c.kind && e.ref === c.ref)) d.credentials.push({ id: newId('cred'), ...c });
  if (x.push !== undefined) d.permissions.push = x.push;
  // A PR needs a pushed branch, so "don't push" also means no PR unless the user asked for one.
  if (x.openPr) d.permissions.openPr = x.openPr;
  else if (x.push === false) d.permissions.openPr = 'none';
  if (x.branchPrefix) d.permissions.branchPrefix = x.branchPrefix;
  if (x.maxChangedLines) d.constraints.maxChangedLines = x.maxChangedLines;
  if (x.protectedPaths?.length) for (const r of d.repos) r.protectedPaths = [...new Set([...(r.protectedPaths ?? []), ...x.protectedPaths])];
  if (x.notes?.length) d.notes.push(...x.notes);
  return { draft: d, rejected };
}

export async function answer(deps: FactoryDeps, rawText: string): Promise<void> {
  const { text, redacted } = redactSecrets(rawText);
  deps.ledger.append({ stream: STREAM, type: 'env.message', actor: 'user', payload: { from: 'user', text, redactedSecrets: redacted } });
  const { draft, step } = currentDraft(deps);
  const q = INTERVIEW[Math.min(step, INTERVIEW.length - 1)];
  const done = step >= INTERVIEW.length;
  const trace = { traceId: newTraceId(), spanId: newSpanId() };

  const out = await runAgent<AnalystExtraction>(deps, {
    contract: contractFor('analyst', { config: deps.config }),
    stream: STREAM,
    stageId: newId('an'),
    trace,
    task: done
      ? 'Setup is complete. Extract only the environment changes this message asks for (new repository paths or URLs, access, push/PR permissions, guard rails). Only include facts the user stated.'
      : `Extract environment facts from the user's answer to: "${q.question}". Only include facts the user stated.`,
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
  const asked = out.output.driver;
  const accepted = !asked || choosesDriver(asked, text, step);
  const { draft: next, rejected } = applyExtraction(draft, accepted ? out.output : { ...out.output, driver: undefined });
  if (!accepted && asked !== draft.driver.name) say(deps, `I kept **${draft.driver.name}** as the driver. To change it, tell me once setup is complete (e.g. "switch to ${asked}").`);
  const skipped = rejected.length ? `\n\n${skippedLines(rejected)}` : '';

  // After the interview, a message is a change request against the landscape, not an answer.
  if (done) {
    if (canonicalJson(next) === canonicalJson(draft)) {
      if (rejected.length) return say(deps, `Nothing changed.${skipped}`);
      return say(deps, 'Setup is complete. To **add a repository**, paste its local path or git URL here, or use the **Repositories** panel. To change access or guard rails, tell me what to change (e.g. "max 100 lines", "allow draft PRs"), or edit the manifest.');
    }
    deps.ledger.append({ stream: STREAM, type: 'env.manifest.drafted', actor: 'agent:analyst', payload: { draft: next } });
    const added = next.repos.filter((r) => !draft.repos.some((d) => d.id === r.id)).map((r) => `**${r.id}**`);
    const switched = next.driver.name !== draft.driver.name ? ` Driver changed from **${draft.driver.name}** to **${next.driver.name}**.` : '';
    say(deps, `${added.length ? `Added ${added.join(', ')}.` : 'Updated the manifest.'}${switched} Re-running probes for the whole landscape. Repos that are already verified stay usable while this runs.${skipped}`);
    await verify(deps);
    return;
  }
  deps.ledger.append({ stream: STREAM, type: 'env.manifest.drafted', actor: 'agent:analyst', payload: { draft: next } });

  // Follow-ups when this step is still unanswered.
  if (q.key === 'driver' && !out.output.driver) return say(deps, `Which driver: Claude Code, Copilot, or mock?${skipped}`);
  if (q.key === 'repos' && next.repos.length === 0) return say(deps, `I didn't catch a repo path or URL. Please give one per line.${skipped}`);

  const nextStep = step + 1;
  deps.ledger.append({ stream: STREAM, type: 'env.step', actor: 'factory', payload: { step: nextStep } });
  if (rejected.length) say(deps, skippedLines(rejected));
  if (nextStep < INTERVIEW.length) return say(deps, INTERVIEW[nextStep].question);
  say(deps, 'Thanks, that\'s everything I need. I\'m running **probes** now: driver SSO, repo access, mirror clone, stack detection and a baseline test run on a clean worktree.');
  await verify(deps);
}

export class SetupInputError extends Error {
  readonly status = 400;
}

/**
 * Add one repository to the landscape after the interview. It's appended to the draft as a new
 * ledger event; the caller re-runs verification, which probes it like every other repo.
 */
export function addRepo(deps: FactoryDeps, input: { location: string; testCommand?: string }): RepoSpec {
  const checked = checkRepoLocation(input.location);
  if (!checked.ok) throw new SetupInputError(checked.error);
  const raw = checked.location;
  if (!raw) throw new SetupInputError('give a local path or a git URL');
  if (/^[a-z]+:\/\/[^/\s]*:[^/\s]*@/i.test(raw) || redactSecrets(raw).redacted) {
    throw new SetupInputError('that location contains a credential. Give the plain URL and let gh, SSH or your credential helper handle access');
  }
  const { draft } = currentDraft(deps);
  const location = normalizeLocation(raw);
  if (draft.repos.some((r) => repoKey(r.location) === repoKey(location))) throw new SetupInputError(`${location} is already in the landscape`);
  const id = uniqueRepoId(draft.repos, location);
  const testCommand = input.testCommand?.trim() || undefined;
  const repo: RepoSpec = { id, name: id, location, ...(testCommand ? { testCommand } : {}) };
  const next: DraftManifest = { ...structuredClone(draft), repos: [...draft.repos, repo] };
  deps.ledger.append({ stream: STREAM, type: 'env.message', actor: 'user', payload: { from: 'user', text: `Add repository ${location}${testCommand ? ` (tests: \`${testCommand}\`)` : ''}` } });
  deps.ledger.append({ stream: STREAM, type: 'env.manifest.drafted', actor: 'user', payload: { draft: next } });
  say(deps, `Added **${id}**. Re-running probes for the whole landscape: repo access, mirror clone, stack detection and a green baseline. Repos that are already verified stay usable while this runs.`);
  return repo;
}

/** Remove a repository from the landscape. Returns how many repos are left. */
export function removeRepo(deps: FactoryDeps, id: string): number {
  const { draft } = currentDraft(deps);
  const repo = draft.repos.find((r) => r.id === id);
  if (!repo) throw new SetupInputError(`no repository ${id} in the landscape`);
  const next: DraftManifest = { ...structuredClone(draft), repos: draft.repos.filter((r) => r.id !== id) };
  deps.ledger.append({ stream: STREAM, type: 'env.message', actor: 'user', payload: { from: 'user', text: `Remove repository ${repo.location}` } });
  deps.ledger.append({ stream: STREAM, type: 'env.manifest.drafted', actor: 'user', payload: { draft: next } });
  say(deps, next.repos.length
    ? `Removed **${id}**. Re-verifying the remaining ${next.repos.length} repo(s).`
    : `Removed **${id}**. There are no repositories left: add one to verify the landscape again.`);
  return next.repos.length;
}

/** Record an edited draft, refusing anything that is not a complete environment manifest. */
export function editDraft(deps: FactoryDeps, draft: unknown): void {
  const checked = EnvironmentManifest.safeParse(draft);
  if (!checked.success) {
    const issues = checked.error.issues.map((i) => `${i.path.join('.') || 'draft'}: ${i.message}`);
    throw new SetupInputError(`the draft is not a complete environment manifest: ${issues.join('; ')}`);
  }
  deps.ledger.append({ stream: STREAM, type: 'env.manifest.drafted', actor: 'user', payload: { draft: checked.data } });
}

interface Probe {
  id: string;
  target: string;
  ok: boolean;
  required: boolean;
  detail: string;
  /** The last lines of command output, for failures. */
  output?: string;
  /** A one-line remediation hint, for failures that have one. */
  hint?: string;
  data?: Record<string, unknown>;
}

/** The last few whole lines of a command's output, without colour codes or blank tail. */
export function outputTail(text: string, maxLines = 15): string {
  const lines = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '').split('\n').map((l) => l.trimEnd());
  while (lines.length && !lines.at(-1)) lines.pop();
  return lines.slice(-maxLines).map((l) => (l.length > 220 ? `${l.slice(0, 217)}…` : l)).join('\n').replace(/```/g, "'''");
}

function recordProbe(deps: FactoryDeps, probe: Probe): Probe {
  const hint = probeHint(probe);
  const p: Probe = hint === undefined ? probe : { ...probe, hint };
  deps.ledger.append({ stream: STREAM, type: 'env.probe.result', actor: 'factory:probe', payload: { ...p } });
  return p;
}

/** Shadow mode for setup: policy decisions go to the setup's stream; a failure to record never fails the setup. */
function setupShadow(deps: FactoryDeps): Shadow {
  return {
    policies: deps.policies, blobs: deps.blobs,
    record: (type, payload) => { try { deps.ledger.append({ stream: STREAM, type, actor: 'factory:policy', payload }); } catch { /* shadow mode must not fail setup */ } },
  };
}

const LOCAL_NETWORK_NOTE = process.platform === 'darwin'
  ? '`localNetwork` is on: the tests of this repo can reach every server on this machine, not only the ones they start'
  : '`localNetwork` is on, and changes nothing on Linux: each run has its own private loopback';

/** Why a suite that passes outside may fail in the sandbox, when its output points that way. */
export function sandboxHint(repo: Pick<RepoSpec, 'localNetwork'>, output: string): string {
  const blocked = /\bE(PERM|ACCES)\b|operation not permitted|permission denied/i.test(output);
  if (process.platform === 'darwin' && !repo.localNetwork && blocked && /\b(listen|bind|connect)\b|127\.0\.0\.1|localhost|::1/i.test(output)) {
    return ' The sandbox blocks local connections, and these tests seem to start a server. To allow them, set `"localNetwork": true` on this repo in the manifest. On macOS its tests can then reach every server on this machine, not only their own.';
  }
  if (blocked || /\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH)\b|could not resolve host/i.test(output)) {
    return ' Tests run in a sandbox with no network and no files outside the worktree, which may be why. For a toolchain in an unusual folder, add it to `sandbox.readPaths` in factory.config.json.';
  }
  return '';
}

const LS_REMOTE_HINT = 'Check that the URL names one repository (owner/repo) and that gh, SSH or your credential helper can read it.';

/** Deterministic verification of every manifest claim. */
export async function verify(deps: FactoryDeps): Promise<boolean> {
  const { draft } = currentDraft(deps);
  deps.ledger.append({ stream: STREAM, type: 'env.probe.started', actor: 'factory:probe', payload: { repos: draft.repos.length } });
  const probes: Probe[] = [];

  const sandbox = await sandboxState(deps.config);
  probes.push(recordProbe(deps, { id: 'sandbox', target: 'this machine', ok: sandbox.ok, required: true, detail: sandbox.detail }));

  const driver = deps.drivers.get(draft.driver.name);
  const dp = await driver.probe();
  const driverOk = dp.installed && (dp.authenticated || draft.driver.ssoConfirmed);
  probes.push(recordProbe(deps, { id: 'driver', target: draft.driver.name, ok: driverOk, required: true, detail: dp.authenticated ? dp.detail : `${dp.detail}${draft.driver.ssoConfirmed ? ' (SSO attested by user)' : ''}`, data: { version: dp.version } }));

  if (draft.permissions.push || draft.permissions.openPr !== 'none') {
    const gh = await exec('gh', ['auth', 'status'], { cwd: process.cwd(), timeoutMs: 20_000, env: testEnv() });
    probes.push(recordProbe(deps, { id: 'gh-cli', target: 'github', ok: gh.code === 0, required: draft.permissions.openPr !== 'none', detail: gh.code === 0 ? 'gh authenticated' : 'gh not authenticated' }));
  }

  const verifiedRepos: RepoSpec[] = [];
  // Nothing of a repo runs without a sandbox, so there is nothing more to verify.
  for (const repo of sandbox.ok ? draft.repos : []) {
    const checked = checkRepoLocation(repo.location);
    if (!checked.ok) {
      probes.push(recordProbe(deps, { id: 'repo-access', target: repo.id, ok: false, required: true, detail: `${checked.error.replace(/\.$/, '')}. Remove it from the Repositories panel.` }));
      continue;
    }
    const remote = isRemote(repo.location);
    const reach = remote
      ? await exec('git', ['ls-remote', '--heads', repo.location], { cwd: process.cwd(), timeoutMs: 30_000, env: { ...testEnv(), GIT_TERMINAL_PROMPT: '0' } })
      : await exec('git', ['-C', repo.location, 'rev-parse', '--git-dir'], { cwd: process.cwd(), timeoutMs: 10_000 });
    const reachable = reach.code === 0 && (remote || existsSync(repo.location));
    const failure = remote
      ? `${(reach.stderr || 'git ls-remote failed').trim().slice(0, 180)} ${LS_REMOTE_HINT}`
      : (reach.stderr || 'not a git repository').trim().slice(0, 300);
    probes.push(recordProbe(deps, { id: 'repo-access', target: repo.id, ok: reachable, required: true, detail: reachable ? 'reachable' : failure }));
    if (!reachable) continue;
    try {
      const mirror = await ensureMirror(deps.config.home, repo.id, repo.location, [draft.permissions.branchPrefix]);
      const branch = repo.defaultBranch ?? (await defaultBranch(mirror));
      const dir = join(deps.config.home, 'baseline', `${repo.id}-${Date.now()}`);
      await createWorktree(mirror, dir, null, branch);
      const files = await trackedFiles(dir);
      const profile = detectProfile(dir, files);
      const enriched: RepoSpec = {
        ...repo,
        defaultBranch: branch,
        testCommand: repo.testCommand ?? profile.testCommand,
        // The detected one belongs to the detected suite; an overridden testCommand may run something else.
        testFileCommand: repo.testFileCommand ?? (repo.testCommand && repo.testCommand !== profile.testCommand ? undefined : profile.testFileCommand),
        lintCommand: repo.lintCommand ?? profile.lintCommand,
        installCommand: repo.installCommand ?? profile.installCommand,
        sourceGlobs: repo.sourceGlobs ?? profile.sourceGlobs,
        testGlobs: repo.testGlobs ?? profile.testGlobs,
      };
      probes.push(recordProbe(deps, { id: 'repo-profile', target: repo.id, ok: !!enriched.testCommand, required: true, detail: enriched.testCommand ? `${profile.stack.join('+') || 'unknown stack'}; ${files.length} files; test: \`${enriched.testCommand}\`` : 'no test command detected: set one in the manifest', data: { ...profile, defaultBranch: branch } }));
      if (enriched.testFileCommand && !isFileCommand(enriched.testFileCommand)) {
        probes.push(recordProbe(deps, { id: 'test-file-command', target: repo.id, ok: false, required: false, detail: `\`${enriched.testFileCommand}\` isn't used: \`testFileCommand\` must be plain words with one \`{file}\`, e.g. \`node --test {file}\`.` }));
        enriched.testFileCommand = undefined;
      }
      if (enriched.testCommand) {
        let installed = true;
        if (enriched.installCommand) {
          const onConnect = shadowConnections(setupShadow(deps), { install: { repoId: repo.id } });
          const inst = await runRepoCommand(deps.config, enriched, 'install', enriched.installCommand, { cwd: dir, timeoutMs: 600_000, onConnect });
          installed = inst.code === 0;
          probes.push(recordProbe(deps, { id: 'repo-install', target: repo.id, ok: inst.code === 0, required: true, detail: inst.code === 0 ? `\`${enriched.installCommand}\` ok` : `\`${enriched.installCommand}\` failed (exit ${inst.code}). Set \`installCommand\` in the manifest if this isn't how the repo installs.`, ...(inst.code === 0 ? {} : { output: outputTail(inst.stderr + '\n' + inst.stdout) }) }));
        }
        if (!installed) {
          // Tests can't mean anything without dependencies; don't bury the real problem under test noise.
          probes.push(recordProbe(deps, { id: 'baseline-tests', target: repo.id, ok: false, required: true, detail: 'skipped: dependencies did not install' }));
        } else {
          const t = await runRepoCommand(deps.config, enriched, 'check', enriched.testCommand, { cwd: dir, timeoutMs: deps.config.budgets.stageTimeoutMs });
          const green = t.code === 0;
          const hint = !green && sandbox.ok && sandbox.kind !== 'off' ? sandboxHint(enriched, `${t.stdout}\n${t.stderr}`) : '';
          probes.push(recordProbe(deps, { id: 'baseline-tests', target: repo.id, ok: green, required: true, detail: green ? `baseline green in ${t.durationMs}ms` : `\`${enriched.testCommand}\` failed (exit ${t.code}) on a clean checkout of ${branch}. The factory needs a green baseline.${hint}`, ...(green ? {} : { output: outputTail(t.stdout + '\n' + t.stderr) }) }));
          if (green && enriched.lintCommand) {
            // A lint or typecheck command becomes a developer gate only if a clean checkout already passes it.
            const l = await runRepoCommand(deps.config, enriched, 'check', enriched.lintCommand, { cwd: dir, timeoutMs: deps.config.budgets.stageTimeoutMs });
            const clean = l.code === 0;
            probes.push(recordProbe(deps, { id: 'baseline-lint', target: repo.id, ok: clean, required: false, detail: clean ? `\`${enriched.lintCommand}\` clean on ${branch}; enforced as a gate` : `\`${enriched.lintCommand}\` fails on a clean checkout of ${branch} (exit ${l.code}), so it isn't used as a gate. Fix the baseline to enable it.`, ...(clean ? {} : { output: outputTail(l.stdout + '\n' + l.stderr) }) }));
            if (!clean) enriched.lintCommand = undefined;
          }
          if (green && enriched.localNetwork) probes.push(recordProbe(deps, { id: 'local-network', target: repo.id, ok: true, required: false, detail: LOCAL_NETWORK_NOTE }));
          if (green) verifiedRepos.push(enriched);
        }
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
  deps.ledger.append({ stream: STREAM, type: 'env.manifest.blocked', actor: 'agent:analyst', payload: { failed: failed.map((f) => ({ id: f.id, target: f.target, detail: f.detail, ...(f.hint ? { hint: f.hint } : {}) })) } });
  say(deps, `❌ **Not ready yet.** ${failed.length} required probe(s) failed:\n${failed.map((f) => `- **${f.id}** (${f.target}): ${f.detail}${f.hint ? ` — ${f.hint}` : ''}${f.output ? `\n\`\`\`\n${f.output}\n\`\`\`` : ''}`).join('\n')}\n\nFix these, edit the manifest if needed, and re-run verification.`);
  return false;
}

export function verifiedManifest(deps: FactoryDeps): EnvironmentManifest | undefined {
  let m: EnvironmentManifest | undefined;
  for (const ev of deps.ledger.stream(STREAM)) {
    if (ev.type === 'env.manifest.verified') m = ev.payload.manifest as EnvironmentManifest;
  }
  return m;
}
