import type { ExecResult } from '../sandbox/exec.ts';
import { matchAnyForbidden } from './tripwires.ts';

/**
 * When may the factory merge its own PR without a human? Only for work that came from an issue, and only when
 * the change is low risk. Everything else waits for a human to review and merge the PR. This file is under
 * src/safety, a protected path, so factory runs cannot loosen it, and the factory's own repo never auto-merges.
 */

/** The issue a work item came from: read by the factory (not an agent) when the work was submitted. */
export interface IssueLink {
  /** "owner/name" of the repo the issue lives in. */
  repo: string;
  number: number;
  url: string;
  /** GitHub's author_association for the issue's author: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE… */
  authorAssociation: string;
  /** Prompt-injection markers found in the issue text, if any. */
  injection: string[];
}

export interface MergeFacts {
  issue?: IssueLink;
  track: string;
  /** "owner/name" of the PR's repo, when known (a GitHub remote). */
  prRepo?: string;
  /** The repo being changed is the factory's own. */
  factoryRepo: boolean;
  /** factory.config.json `autoMerge[repoId]`; anything but false allows it. */
  repoAllows: boolean;
  slices: number;
  /** Slices reused from an earlier run: their checks ran there, not in this run. */
  reusedSlices: number;
  grants: string[];
  changedFiles: string[];
  criticalPaths: string[];
  protectedPaths: string[];
  tripwires: number;
  securityFindings: number;
  /** Slices whose tests were changed after the developer reported a problem with them. Absent in older records. */
  testCorrections?: number;
  /** The work must not change behaviour (e.g. a refactor). Absent in older records. */
  noBehaviourChange?: boolean;
}

export interface MergeDecision {
  auto: boolean;
  /** Why a human must review, or (when auto) the one line saying why it is low risk. */
  reasons: string[];
}

const TRUSTED_AUTHORS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const LOW_RISK_TRACKS = new Set(['XS', 'S']);

export function mergeDecision(f: MergeFacts): MergeDecision {
  const reasons: string[] = [];
  if (!f.issue) return { auto: false, reasons: ['not from an issue'] };
  if (f.factoryRepo) reasons.push("the factory's own repo always needs a human review");
  if (!f.repoAllows) reasons.push('auto-merge is turned off for this repo');
  if (!f.prRepo || f.prRepo.toLowerCase() !== f.issue.repo.toLowerCase()) reasons.push(`the issue is not in this PR's repo (${f.issue.repo})`);
  if (!TRUSTED_AUTHORS.has(f.issue.authorAssociation.toUpperCase())) reasons.push(`the issue's author is not a repo collaborator (${f.issue.authorAssociation || 'unknown'})`);
  if (f.issue.injection.length) reasons.push('the issue text contains prompt-injection markers');
  if (!LOW_RISK_TRACKS.has(f.track)) reasons.push(`track ${f.track} is above S`);
  if (f.slices !== 1) reasons.push(`${f.slices} slices (stacked PRs)`);
  if (f.reusedSlices) reasons.push('resumed run: reused slices were checked in an earlier run');
  if (f.grants.length) reasons.push(`path grants: ${f.grants.join(', ')}`);
  const critical = f.changedFiles.filter((p) => matchAnyForbidden(p, f.criticalPaths));
  if (critical.length) reasons.push(`touches critical paths: ${critical.slice(0, 3).join(', ')}`);
  const protectedHit = f.changedFiles.filter((p) => matchAnyForbidden(p, f.protectedPaths));
  if (protectedHit.length) reasons.push(`touches protected paths: ${protectedHit.slice(0, 3).join(', ')}`);
  if (f.tripwires) reasons.push(`${f.tripwires} tripwire(s) fired`);
  if (f.securityFindings) reasons.push(`${f.securityFindings} security finding(s)`);
  if (f.testCorrections) reasons.push(`tests changed after the developer reported a problem with them, in ${f.testCorrections} slice(s)`);
  if (f.noBehaviourChange) reasons.push('work without a behaviour change always needs a human review');
  if (reasons.length) return { auto: false, reasons };
  return { auto: true, reasons: [`low risk: track ${f.track}, one slice, collaborator issue, no grants, critical or protected paths, tripwires or security findings`] };
}

/** "owner/name" for a GitHub remote URL (https or ssh), else undefined. */
export function githubRepo(location: string): string | undefined {
  const m = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(location.trim());
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : undefined;
}

/** Two repo locations name the same repo: the same GitHub repo, or the same path. */
export function sameRepo(a: string, b: string): boolean {
  const ga = githubRepo(a);
  const gb = githubRepo(b);
  if (ga || gb) return ga === gb;
  const norm = (p: string) => p.trim().replace(/\/+$/, '');
  return norm(a) === norm(b);
}

type Run = (args: string[]) => Promise<ExecResult>;

export interface AutoMergeOptions {
  /** Runs `gh` with these args (in the mirror). */
  gh: Run;
  /** The commit the factory's gates passed; the merge is refused if the PR head moved. */
  headSha: string;
  /** How long to wait for CI before leaving the PR to a human. */
  timeoutMs: number;
  /** How long "no checks reported" may last before we conclude the repo has no CI. */
  noChecksGraceMs: number;
  pollMs: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
}

export interface AutoMergeResult {
  merged: boolean;
  detail: string;
}

const PASSING = new Set(['pass', 'skipping']);
const FAILING = new Set(['fail', 'cancel']);

/** Wait for the PR's CI to go green, then squash-merge it. Any failure, timeout or missing CI leaves it to a human. */
export async function autoMerge(url: string, o: AutoMergeOptions): Promise<AutoMergeResult> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const started = now();
  // A draft PR cannot be merged. `gh pr ready` on a PR that is already ready is harmless.
  await o.gh(['pr', 'ready', url]);
  for (;;) {
    if (o.signal?.aborted) return { merged: false, detail: 'cancelled while waiting for CI' };
    const r = await o.gh(['pr', 'checks', url, '--json', 'name,bucket']);
    let checks: { name: string; bucket: string }[] = [];
    try { checks = JSON.parse(r.stdout || '[]'); } catch { checks = []; }
    const elapsed = now() - started;
    if (!checks.length) {
      if (elapsed >= o.noChecksGraceMs) return { merged: false, detail: 'no CI checks reported; a human must review' };
    } else {
      const failed = checks.filter((c) => FAILING.has(c.bucket));
      if (failed.length) return { merged: false, detail: `CI failed: ${failed.map((c) => c.name).join(', ')}` };
      if (checks.every((c) => PASSING.has(c.bucket))) break;
    }
    if (elapsed >= o.timeoutMs) return { merged: false, detail: `CI still pending after ${Math.round(o.timeoutMs / 60_000)} min` };
    await sleep(o.pollMs);
  }
  const m = await o.gh(['pr', 'merge', url, '--squash', '--match-head-commit', o.headSha]);
  if (m.code !== 0) return { merged: false, detail: `merge refused: ${(m.stderr || m.stdout).trim().slice(-300)}` };
  return { merged: true, detail: `squash-merged at ${o.headSha.slice(0, 12)} after CI passed` };
}
