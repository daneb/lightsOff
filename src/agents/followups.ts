import { createHash } from 'node:crypto';
import { redactSecrets } from '../safety/scanners.ts';

/** Follow-ups from a finished run, filed as GitHub issues (deduplicated by a fingerprint marker in the body). */

export interface FollowUp { text: string; role: string; slice: string; file?: string }
export interface AgentOutput { role: string; slice: string; output: unknown }
export type GhRunner = (args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;
export interface FiledFollowUps {
  filed: { number: number; url: string; fingerprint: string }[];
  skipped: { fingerprint: string; reason: string }[];
  overCap: number;
  error?: string;
}

const MAX_PER_RUN = 5;
const TITLE_MAX = 80;
const LABELS = ['factory', 'follow-up'];
const FALSE_POSITIVE = /false positive/i;
type Finding = { severity?: string; message?: string; file?: string };

const findingsOf = (o: AgentOutput): Finding[] => ((o.output as { findings?: Finding[] })?.findings ?? []);

function fromFindings(outputs: AgentOutput[], role: string, severities: string[]): FollowUp[] {
  return outputs.filter((o) => o.role === role).flatMap((o) => findingsOf(o)
    .filter((f) => severities.includes(f.severity ?? '') && f.message && !FALSE_POSITIVE.test(f.message))
    .map((f) => ({ text: f.message!, role, slice: o.slice, ...(f.file ? { file: f.file } : {}) })));
}

/** Low/medium security findings, then minor review findings, then developer followUps. */
export function collectFollowUps(outputs: AgentOutput[]): FollowUp[] {
  const dev = outputs.filter((o) => o.role === 'developer').flatMap((o) =>
    ((o.output as { followUps?: string[] })?.followUps ?? []).map((text) => ({ text, role: 'developer', slice: o.slice })));
  return [...fromFindings(outputs, 'security', ['medium', 'low']), ...fromFindings(outputs, 'reviewer', ['minor']), ...dev];
}

export function fingerprint(text: string, file?: string): string {
  const normalized = text.toLowerCase().replace(/\s+/g, ' ');
  return createHash('sha256').update(`${normalized}\n${file ?? ''}`).digest('hex').slice(0, 16);
}

export function issueTitle(text: string): string {
  const sentence = /^[\s\S]*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;
  if (sentence.length <= TITLE_MAX) return sentence;
  const cut = sentence.slice(0, TITLE_MAX);
  const end = cut.lastIndexOf(' ');
  return `${(end > 0 ? cut.slice(0, end) : cut.slice(0, TITLE_MAX - 1)).trimEnd()}…`;
}

const marker = (fp: string) => `<!-- lightsoff:followup:${fp} -->`;

function issueBody(f: FollowUp, fp: string, runId: string, prUrl?: string): string {
  return [
    f.text, '', '---',
    `Source: ${f.role}, slice ${f.slice}${f.file ? `, file \`${f.file}\`` : ''}`,
    `Run: \`${runId}\`${prUrl ? `\nPR: ${prUrl}` : ''}`,
    '', marker(fp),
  ].join('\n');
}

async function call(gh: GhRunner, args: string[]): Promise<string> {
  const r = await gh(args);
  if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed (${r.code}): ${(r.stderr || r.stdout).slice(-300)}`);
  return r.stdout;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** File new follow-ups (at most 5) and emit run.followups.filed. Never throws: gh failures are recorded. */
export async function fileFollowUps(opts: { gh: GhRunner; repo: string; runId: string; prUrl?: string; followUps: FollowUp[]; emit: (type: string, payload: FiledFollowUps) => void }): Promise<FiledFollowUps> {
  const { gh, repo } = opts;
  const result: FiledFollowUps = { filed: [], skipped: [], overCap: 0 };
  try {
    const open = JSON.parse(await call(gh, ['issue', 'list', '--repo', repo, '--label', 'factory', '--state', 'open', '--json', 'number,body', '--limit', '200'])) as { body?: string }[];
    const seen = new Set<string>();
    const toFile: { f: FollowUp; fp: string }[] = [];
    for (const f of opts.followUps) {
      const fp = fingerprint(f.text, f.file);
      if (seen.has(fp)) { result.skipped.push({ fingerprint: fp, reason: 'duplicate within this run' }); continue; }
      seen.add(fp);
      if (open.some((i) => i.body?.includes(marker(fp)))) result.skipped.push({ fingerprint: fp, reason: 'already open' });
      else if (toFile.length >= MAX_PER_RUN) result.overCap++;
      else toFile.push({ f, fp });
    }
    if (toFile.length) for (const label of LABELS) await call(gh, ['label', 'create', label, '--force', '--repo', repo]);
    for (const { f, fp } of toFile) {
      const title = issueTitle(redactSecrets(f.text).text);
      const body = redactSecrets(issueBody(f, fp, opts.runId, opts.prUrl)).text;
      try {
        const url = (await call(gh, ['issue', 'create', '--repo', repo, '--title', title, '--body', body, ...LABELS.flatMap((l) => ['--label', l])])).trim().split('\n').pop() ?? '';
        result.filed.push({ number: Number(/\/(\d+)$/.exec(url)?.[1] ?? 0), url, fingerprint: fp });
      } catch (err) {
        result.skipped.push({ fingerprint: fp, reason: `create failed: ${message(err)}` });
      }
    }
  } catch (err) {
    result.error = message(err);
  }
  opts.emit('run.followups.filed', result);
  return result;
}
