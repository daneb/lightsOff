/**
 * Issue intake: read a GitHub issue (and its collaborators' comments) into a work request.
 * Issue text is untrusted data: it only ends up in the returned request, never in gh arguments.
 */
import { githubRepo, type IssueLink } from '../safety/merge-policy.ts';
import { INJECTION_MARKERS } from '../safety/tripwires.ts';

export type GhResult = { code: number | null; stdout: string; stderr: string };
export type Gh = (args: string[]) => GhResult | Promise<GhResult>;
export interface IssueRequest { title: string; request: string; issue: IssueLink }

export class IssueError extends Error {
  readonly status: 400 | 502;
  constructor(status: 400 | 502, message: string) {
    super(message);
    this.status = status;
    this.name = 'IssueError';
  }
}

const MAX_COMMENTS = 50;
const MAX_CHARS = 20_000;
const COLLABORATORS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const ISSUE_URL = /^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(issues|pull)\/(\d+)\/?(?:[?#].*)?$/i;

function checkRepo(repo: string): string {
  const parts = repo.split('/');
  const valid = parts.length === 2 && parts.every((p) => /^[\w.-]+$/.test(p) && p !== '.' && p !== '..');
  if (!valid) throw new IssueError(400, 'invalid repo name');
  return repo.toLowerCase();
}

const CLOSING_LINE = /^closes #\d{1,9}(?:, ?#\d{1,9})*\.?$/i;

/**
 * The `Closes …` lines for a pull request. A request read from an issue closes only that issue;
 * a written request closes the issues named on its whole `Closes #N[, #M]` lines, each once.
 * `word` is used in every returned line (`Refs` refers to the issues without closing them).
 */
export function closingLines(request: string, issue?: IssueLink, word: 'Closes' | 'Refs' = 'Closes'): string[] {
  if (issue) return [`${word} ${issue.repo}#${issue.number}`];
  const numbers = new Set<number>();
  for (const line of request.split('\n').map((l) => l.trim())) {
    if (!CLOSING_LINE.test(line)) continue;
    for (const m of line.matchAll(/#(\d+)/g)) numbers.add(Number(m[1]));
  }
  return [...numbers].map((n) => `${word} #${n}`);
}

/** The issue number a reference ("#42", "42" or an issue URL) points at in `repo`. */
export function parseIssueRef(repo: string, ref: string): number {
  const own = checkRepo(repo);
  const short = /^#?(\d+)$/.exec(ref.trim());
  if (short) return Number(short[1]);
  const m = ISSUE_URL.exec(ref.trim());
  if (!m) throw new IssueError(400, 'malformed issue reference');
  const urlRepo = githubRepo(`https://github.com/${m[1]}/${m[2]}`) ?? `${m[1]}/${m[2]}`;
  if (urlRepo !== own) throw new IssueError(400, `issue belongs to a different repo (${urlRepo})`);
  if (m[3].toLowerCase() === 'pull') throw new IssueError(400, 'that is a pull request, not an issue');
  return Number(m[4]);
}

async function ghJson(gh: Gh, args: string[]): Promise<any> {
  const res = await gh(args);
  if (res.code !== 0) throw new IssueError(502, `gh failed: ${res.stderr.trim().slice(0, 300)}`);
  try {
    return JSON.parse(res.stdout);
  } catch {
    throw new IssueError(502, 'gh returned output that is not JSON');
  }
}

const hasInjection = (text: string) => INJECTION_MARKERS.some((re) => re.test(text));
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Read an open issue and its collaborators' comments into a work request. */
export async function readIssue(gh: Gh, repo: string, ref: string): Promise<IssueRequest> {
  const number = parseIssueRef(repo, ref);
  const path = `repos/${repo}/issues/${number}`;
  const issue = await ghJson(gh, ['api', path]);
  if (issue.pull_request) throw new IssueError(400, 'that is a pull request, not an issue');
  if (issue.state !== 'open') throw new IssueError(400, `issue #${number} is ${issue.state}`);
  const comments: any[] = await ghJson(gh, ['api', '--paginate', `${path}/comments`]);
  if (!Array.isArray(comments)) throw new IssueError(502, 'gh returned unexpected comments output');

  const title = String(issue.title ?? '');
  const body = String(issue.body ?? '');
  const included = comments.filter((c) => COLLABORATORS.has(c.author_association));
  const excluded = comments.length - included.length;
  const kept = included.slice(0, MAX_COMMENTS);

  const injection: string[] = [];
  if (hasInjection(title)) injection.push('title');
  if (hasInjection(body)) injection.push('body');
  kept.forEach((c, i) => hasInjection(String(c.body ?? '')) && injection.push(`comment ${i + 1}`));

  const lines = [`# ${title}`, '', String(issue.html_url ?? ''), '', body];
  for (const c of kept) lines.push('', `## Comment by ${c.user?.login ?? 'unknown'}`, '', String(c.body ?? ''));
  if (excluded > 0) {
    lines.push('', `${plural(excluded, 'comment from non-collaborators was', 'comments from non-collaborators were')} left out`);
  }
  const request = capRequest(lines.join('\n'), included.length - kept.length);

  const link: IssueLink = {
    repo, number, url: String(issue.html_url ?? ''), authorAssociation: String(issue.author_association ?? ''), injection,
  };
  return { title, request, issue: link };
}

/** `policies` holds the ids of the policies that decided, when known. */
export interface MergeDecisionSummary { auto: boolean; reasons: string[]; policies?: string[] }

/** The issue comment for a PR, built only from factory data (never issue content). */
export function issueCommentText(prUrl: string, decision: MergeDecisionSummary): string {
  const text = decision.auto
    ? `${prUrl}\n\nThe factory will merge it when CI passes.`
    : `${prUrl}\n\nIt needs a human review because:\n${decision.reasons.map((r) => `- ${r}`).join('\n')}`;
  const policies = decision.policies ?? [];
  return policies.length ? `${text}\n\nDecided by: ${policies.map((p) => `\`${p}\``).join(', ')}` : text;
}

/** Post `text` as a comment on the issue; gh arguments are separate argv elements. Never throws. */
export async function commentOnIssue(gh: Gh, issue: IssueLink, text: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await gh(['issue', 'comment', String(issue.number), '--repo', issue.repo, '--body', text]);
    if (res.code !== 0) return { ok: false, detail: `gh exited ${res.code}: ${res.stderr.trim()}`.slice(0, 300) };
    return { ok: true, detail: res.stdout.trim().slice(0, 300) };
  } catch (err) {
    return { ok: false, detail: String((err as Error)?.message ?? err).slice(0, 300) };
  }
}

export interface CommentOnceInput {
  gh: Gh;
  issue: IssueLink | undefined;
  prUrl: string | undefined;
  decision: MergeDecisionSummary;
  events: Iterable<{ type: string; payload: unknown }>;
  emit: (type: string, payload: { prUrl: string; ok: boolean; detail: string }) => void;
}

/** Comment once per prUrl: skip when there is no issue or PR, or a work.issue.commented already exists for it. */
export async function commentOnIssueOnce({ gh, issue, prUrl, decision, events, emit }: CommentOnceInput): Promise<void> {
  if (!issue || !prUrl) return;
  for (const e of events) {
    if (e.type === 'work.issue.commented' && (e.payload as { prUrl?: string })?.prUrl === prUrl) return;
  }
  const r = await commentOnIssue(gh, issue, issueCommentText(prUrl, decision));
  emit('work.issue.commented', { prUrl, ok: r.ok, detail: r.detail });
}

/** Enforce the character cap and end with one line saying what was cut, if anything. */
function capRequest(text: string, cutComments: number): string {
  const cut: string[] = [];
  if (cutComments > 0) cut.push(`${plural(cutComments, 'comment was', 'comments were')} cut (limit ${MAX_COMMENTS})`);
  const note = (extra: string[]) => `\n\n${[...cut, ...extra].join('; ')}`;
  if (text.length + (cut.length ? note([]).length : 0) <= MAX_CHARS) return cut.length ? text + note([]) : text;
  const tail = note([`text was cut at ${MAX_CHARS} characters`]);
  return text.slice(0, MAX_CHARS - tail.length) + tail;
}
