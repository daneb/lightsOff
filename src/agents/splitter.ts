import { join } from 'node:path';
import { newId } from '../core/canonical.ts';
import { newSpanId, newTraceId } from '../core/telemetry.ts';
import { contractFor } from '../contracts/roles.ts';
import type { Design, EnvironmentManifest, Slice, Spec } from '../contracts/schemas.ts';
import { INJECTION_MARKERS } from '../safety/tripwires.ts';
import { createWorktree, ensureMirror, removeWorktree, repoMap, resolveRef, trackedFiles } from '../sandbox/workspace.ts';
import type { FactoryDeps } from './deps.ts';
import { runAgent } from './runtime.ts';
import { loadWork, workStream, type WorkState } from './supervisor.ts';

export const SPLIT_REJECTION = 'XL: split into smaller work items';
const MIN_ITEMS = 2;
const MAX_ITEMS = 6;
const ITEM_BUDGET_FACTOR = 3;

export interface SplitItem { key: string; title: string; request: string; dependsOn: string[] }

/** Why a set of architect slices is not a valid split, or undefined when it is. */
function splitProblem(slices: Slice[], itemLimit: number): string | undefined {
  if (slices.length < MIN_ITEMS) return `the architect proposed ${slices.length} item(s), fewer than ${MIN_ITEMS}`;
  if (slices.length > MAX_ITEMS) return `the architect proposed ${slices.length} items, more than ${MAX_ITEMS}`;
  const ids = new Set<string>();
  for (const s of slices) {
    if (ids.has(s.id)) return `duplicate item id ${s.id}`;
    ids.add(s.id);
  }
  for (const s of slices) {
    const unknown = s.dependsOn.find((d) => !ids.has(d));
    if (unknown !== undefined) return `item ${s.id} depends on unknown id ${unknown}`;
  }
  const deps = new Map(slices.map((s) => [s.id, s.dependsOn]));
  const done = new Set<string>();
  const visiting = new Set<string>();
  const cyclic = (id: string): boolean => {
    if (done.has(id)) return false;
    if (visiting.has(id)) return true;
    visiting.add(id);
    if (deps.get(id)!.some(cyclic)) return true;
    visiting.delete(id);
    done.add(id);
    return false;
  };
  const inCycle = slices.find((s) => cyclic(s.id));
  if (inCycle) return `dependency cycle through item ${inCycle.id}`;
  const oversized = slices.find((s) => s.estimatedLines > itemLimit);
  if (oversized) return `item ${oversized.id} (${oversized.title}) estimates ${oversized.estimatedLines} lines, over the per-item limit of ${itemLimit}`;
  return undefined;
}

const MAX_TITLE = 120;
const MAX_CRITERION = 500;
const MAX_PATH = 200;
const SLICE_ID = /^[A-Za-z0-9._-]{1,40}$/;

/** Collapse every run of whitespace and Cc/Cf characters into one space, then trim. */
const oneLine = (s: string): string => s.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
const hasInjection = (text: string) => INJECTION_MARKERS.some((re) => re.test(text));
/** A non-empty relative path with no '..' segment, at most MAX_PATH characters. */
const safePath = (p: string): boolean =>
  p.length > 0 && p.length <= MAX_PATH && !/^([/\\]|[A-Za-z]:)/.test(p) && !p.split(/[/\\]/).includes('..');

/** Clean architect slice text to one line, check it, then bound it. Never echoes matched marker text. */
function sanitizeSlices(slices: Slice[]): { slices: Slice[] } | { problem: string } {
  const out: Slice[] = [];
  for (const [i, raw] of slices.entries()) {
    const item = `item ${i + 1}`;
    const s: Slice = {
      ...raw,
      id: oneLine(raw.id),
      title: oneLine(raw.title),
      acceptanceCriteria: raw.acceptanceCriteria.map(oneLine),
      sourcePaths: raw.sourcePaths.map(oneLine),
      dependsOn: raw.dependsOn.map(oneLine),
    };
    const fields: [string, string[]][] = [['id', [s.id]], ['title', [s.title]], ['acceptanceCriteria', s.acceptanceCriteria], ['sourcePaths', s.sourcePaths], ['dependsOn', s.dependsOn]];
    const marked = fields.find(([, values]) => values.some(hasInjection));
    if (marked) return { problem: `${item} has an injection marker in its ${marked[0]}` };
    if (!SLICE_ID.test(s.id)) return { problem: `${item} has an invalid id (1 to 40 letters, digits, '.', '-' or '_')` };
    if (!s.title) return { problem: `${item} has an empty title` };
    out.push({
      ...s,
      title: s.title.slice(0, MAX_TITLE),
      acceptanceCriteria: s.acceptanceCriteria.map((ac) => ac.slice(0, MAX_CRITERION)),
      sourcePaths: s.sourcePaths.filter(safePath),
    });
  }
  return { slices: out };
}

function expandAc(ac: string, spec: Spec | undefined): string {
  const c = spec?.acceptanceCriteria.find((a) => a.id === ac);
  return c ? `${c.id}: ${c.scenario}. Given ${c.given}, when ${c.when}, then ${c.then}` : ac;
}

function toItems(parent: WorkState, slices: Slice[], spec: Spec | undefined): SplitItem[] {
  const titles = new Map(slices.map((s) => [s.id, s.title]));
  return slices.map((s, i) => ({
    key: s.id,
    title: s.title,
    dependsOn: s.dependsOn,
    request: [
      `Part ${i + 1} of ${slices.length} of ${oneLine(parent.title)}: ${s.title}`,
      '',
      'Acceptance criteria:',
      ...s.acceptanceCriteria.map((ac) => `- ${expandAc(ac, spec)}`),
      '',
      ...(s.sourcePaths.length ? [`Likely files: ${s.sourcePaths.join(', ')}`] : []),
      ...(s.dependsOn.length ? [`Builds on: ${s.dependsOn.map((d) => titles.get(d)).join(', ')}`] : []),
    ].join('\n'),
  }));
}

const splitMessage = (items: SplitItem[]) => {
  const titles = new Map(items.map((i) => [i.key, i.title]));
  const lines = items.map((i, k) => `${k + 1}. **${i.title}**: ${i.dependsOn.length ? `builds on ${i.dependsOn.map((d) => titles.get(d)).join(', ')}` : 'builds on nothing'}`);
  return `The Architect proposes splitting this into ${items.length} work items:\n\n${lines.join('\n')}\n\nThe split is waiting for your decision.`;
};

/** Ask the architect to split an XL work request into 2–6 smaller items; records a proposal or a rejection. */
export async function proposeSplit(deps: FactoryDeps, workId: string, manifest: EnvironmentManifest): Promise<void> {
  const stream = workStream(workId);
  const reject = (detail: string) => {
    deps.ledger.append({ stream, type: 'work.rejected', actor: 'agent:supervisor', payload: { reason: `${SPLIT_REJECTION}: ${detail}` } });
    // The operator reads the conversation, not the ledger: say why, as the XL rejection always did.
    deps.ledger.append({ stream, type: 'work.message', actor: 'agent:supervisor', payload: { from: 'supervisor', text: `I couldn't propose a split: ${detail}. Please split it into independent work items.` } });
  };
  const w = loadWork(deps, workId);
  if (!w) throw new Error(`unknown work ${workId}`);
  const repo = manifest.repos.find((r) => r.id === w.repoId) ?? manifest.repos[0];
  const spec = w.specAccepted ? w.spec : undefined;
  const itemLimit = ITEM_BUDGET_FACTOR * Math.min(manifest.constraints.maxChangedLines, deps.config.budgets.maxChangedLines);
  try {
    if (!repo) return void reject('the verified environment has no repositories');
    const mirror = await ensureMirror(deps.config.home, repo.id, repo.location, [manifest.permissions.branchPrefix]);
    const dir = join(deps.config.home, 'work', 'splits', newId('sp'));
    await createWorktree(mirror, dir, null, await resolveRef(mirror, repo.defaultBranch ?? 'HEAD'));
    let slices: Slice[];
    try {
      const out = await runAgent<Design>(deps, {
        contract: contractFor('architect', { config: deps.config, repo }),
        stream, stageId: newId('st_split'), trace: { traceId: newTraceId(), spanId: newSpanId() }, cwd: dir,
        task: `This request is too large for one change. Split it into ${MIN_ITEMS} to ${MAX_ITEMS} independently shippable work items, returned as slices. ` +
          `Each item must be at most ${itemLimit} changed lines (estimatedLines). Use dependsOn for items that build on others; no cycles.`,
        artifacts: { spec: spec ?? w.request, 'repo-map': repoMap(await trackedFiles(dir)), 'repo-profile': { defaultBranch: repo.defaultBranch, testCommand: repo.testCommand, sourceGlobs: repo.sourceGlobs, testGlobs: repo.testGlobs } },
        hints: { request: w.request, title: w.title, spec: spec ?? { title: w.title, acceptanceCriteria: [] }, sourceGlobs: repo.sourceGlobs, testGlobs: repo.testGlobs },
        issuedFor: { workId },
      });
      if (!out.ok || !out.output) return void reject(`architect failed: ${out.error ?? 'no valid Design output'}`);
      slices = out.output.slices;
    } finally {
      await removeWorktree(mirror, dir);
    }
    const sanitized = sanitizeSlices(slices);
    if ('problem' in sanitized) return void reject(sanitized.problem);
    slices = sanitized.slices;
    const problem = splitProblem(slices, itemLimit);
    if (problem) return void reject(problem);
    const items = toItems(w, slices, spec);
    deps.ledger.append({ stream, type: 'work.split.proposed', actor: 'agent:supervisor', payload: { items } });
    deps.ledger.append({ stream, type: 'work.message', actor: 'agent:supervisor', payload: { from: 'supervisor', kind: 'split', text: splitMessage(items) } });
  } catch (err) {
    reject(`architect failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
