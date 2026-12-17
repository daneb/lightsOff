/**
 * Backlog: a repo's open GitHub issues, with type, priority and size read from labels, sorted for work.
 * Issue text is untrusted data: it never ends up in gh arguments.
 */
import { githubRepo } from '../safety/merge-policy.ts';
import { TriageAssessment } from '../contracts/schemas.ts';
import type { Gh } from './issues.ts';
import { complexityScore } from './supervisor.ts';

type Type = TriageAssessment['type'];
type Priority = TriageAssessment['priority'];
type Size = TriageAssessment['size'];

export interface BacklogItem {
  number: number; title: string; url: string; createdAt: string; author: string; labels: string[];
  type?: Type; priority?: Priority; size?: Size; triaged: boolean;
}

export class BacklogError extends Error {
  readonly status: 400 | 404 | 409 | 502;
  constructor(status: 400 | 404 | 409 | 502, message: string) {
    super(message);
    this.status = status;
    this.name = 'BacklogError';
  }
}

const TYPES: readonly string[] = TriageAssessment.shape.type.options;
const PRIORITIES: readonly string[] = TriageAssessment.shape.priority.options;
const SIZES: readonly string[] = TriageAssessment.shape.size.options;
const MAX_ERROR = 300;

/** The repo with this id and its GitHub "owner/name". 404 if unknown, 400 if not a GitHub remote. */
export function resolveGithubRepo<R extends { id: string; location: string }>(repos: R[] | undefined, repoId: string): { repo: R; slug: string } {
  const repo = repos?.find((r) => r.id === repoId);
  if (!repo) throw new BacklogError(404, `unknown repo: ${repoId}`);
  const slug = githubRepo(repo.location);
  if (!slug) throw new BacklogError(400, `repo ${repoId} has no GitHub remote`);
  return { repo, slug };
}

/** Type, priority and size from `type:`, `priority:` and `size:` labels. Only enum values count; the highest priority wins. */
export function parseLabels(labels: string[]): { type?: Type; priority?: Priority; size?: Size } {
  const values = (prefix: string, allowed: readonly string[]) =>
    labels.filter((l) => l.startsWith(prefix)).map((l) => l.slice(prefix.length)).filter((v) => allowed.includes(v));
  const out: { type?: Type; priority?: Priority; size?: Size } = {};
  const [type] = values('type:', TYPES);
  const priority = values('priority:', PRIORITIES).sort()[0];
  const [size] = values('size:', SIZES);
  if (type) out.type = type as Type;
  if (priority) out.priority = priority as Priority;
  if (size) out.size = size as Size;
  return out;
}

const rank = (value: string | undefined, order: readonly string[]) => (value ? order.indexOf(value) : order.length);

/** P0..P3 then untriaged; bug first; XS < S < M < L < XL < none; oldest first. */
export function compareItems(a: BacklogItem, b: BacklogItem): number {
  return rank(a.priority, PRIORITIES) - rank(b.priority, PRIORITIES)
    || Number(b.type === 'bug') - Number(a.type === 'bug')
    || rank(a.size, SIZES) - rank(b.size, SIZES)
    || Date.parse(a.createdAt) - Date.parse(b.createdAt);
}

interface RawIssue { number: number; title: string; url: string; createdAt: string; author?: { login?: string }; labels?: { name: string }[] }

function toItem(raw: RawIssue): BacklogItem {
  const labels = (raw.labels ?? []).map((l) => l.name);
  const parsed = parseLabels(labels);
  return {
    number: raw.number, title: raw.title, url: raw.url, createdAt: raw.createdAt, author: raw.author?.login ?? '',
    labels, ...parsed, triaged: parsed.priority !== undefined,
  };
}

/** The sorted open issues of a registered GitHub repo. */
export async function listBacklog(gh: Gh, repos: { id: string; location: string }[] | undefined, repoId: string): Promise<BacklogItem[]> {
  const { slug } = resolveGithubRepo(repos, repoId);
  const res = await gh(['issue', 'list', '--repo', slug, '--state', 'open', '--limit', '200', '--json', 'number,title,labels,createdAt,url,author']);
  if (res.code !== 0) throw new BacklogError(502, `gh failed: ${(res.stderr || res.stdout).trim().slice(0, MAX_ERROR)}`);
  let raw: RawIssue[];
  try {
    raw = JSON.parse(res.stdout);
  } catch {
    throw new BacklogError(502, 'gh returned invalid JSON');
  }
  return raw.map(toItem).sort(compareItems);
}

const BUG_WORDS = /\b(bug|error|crash|broken|fails|regression)\b/i;

/** The no-agent triage: bug keywords as whole words (else feature), P2, size from complexityScore(). */
export function deterministicTriage(issue: { title: string; body: string }): TriageAssessment {
  const text = `${issue.title}\n\n${issue.body}`;
  const complexity = complexityScore(text, undefined, { files: [] });
  const type = BUG_WORDS.test(text) ? 'bug' : 'feature';
  return { type, priority: 'P2', size: complexity.track, rationale: `Deterministic: ${type} by keywords; ${complexity.rationale}` };
}

/** Labels for the categories (type, priority, size) the issue doesn't have yet. */
export function missingLabels(existing: string[], a: Pick<TriageAssessment, 'type' | 'priority' | 'size'>): string[] {
  const has = parseLabels(existing);
  const out: string[] = [];
  if (!has.type) out.push(`type:${a.type}`);
  if (!has.priority) out.push(`priority:${a.priority}`);
  if (!has.size) out.push(`size:${a.size}`);
  return out;
}

async function runGh(gh: Gh, args: string[]): Promise<string> {
  const res = await gh(args);
  if (res.code !== 0) throw new BacklogError(502, `gh failed: ${(res.stderr || res.stdout).trim().slice(0, MAX_ERROR)}`);
  return res.stdout;
}

/** Adds only the missing category labels, creating absent repo labels first (never --force, never removes). */
export async function applyTriageLabels(
  gh: Gh, slug: string, issue: { number: number; labels: string[] }, a: Pick<TriageAssessment, 'type' | 'priority' | 'size'>,
): Promise<string[]> {
  const labels = missingLabels(issue.labels, a);
  if (labels.length === 0) return [];
  const listed = await runGh(gh, ['label', 'list', '--repo', slug, '--json', 'name', '--limit', '200']);
  let repoLabels: Set<string>;
  try {
    repoLabels = new Set((JSON.parse(listed) as { name: string }[]).map((l) => l.name));
  } catch {
    throw new BacklogError(502, 'gh returned invalid JSON');
  }
  for (const name of labels.filter((l) => !repoLabels.has(l))) {
    await runGh(gh, ['label', 'create', name, '--repo', slug]);
  }
  await runGh(gh, ['issue', 'edit', String(issue.number), '--repo', slug, '--add-label', labels.join(',')]);
  return labels;
}
