// Plain TypeScript (no JSX/React) so Node's test runner can import it directly.

export type PostFn = (path: string, body?: unknown) => Promise<unknown>;
export type DecisionResult = { ok: true } | { ok: false; error: string };

export type SplitItem = { key: string; title: string; request: string; dependsOn: string[] };
export type SplitRow = { key: string; title: string; request: string; buildsOn: string[] };
export type WorkRef = { id: string; title: string; status: string };
type WorkLike = { id: string; title?: string; status?: string; parentId?: string; children?: { key: string; workId: string }[]; dependsOn?: string[] };
export type Lineage = { parent: { id: string; title: string } | undefined; children: WorkRef[]; waitingOn: WorkRef[] };

export function splitRows(items: SplitItem[]): SplitRow[] {
  const titles = new Map(items.map((i) => [i.key, i.title]));
  return items.map(({ key, title, request, dependsOn }) => ({
    key, title, request,
    buildsOn: dependsOn.flatMap((k) => (titles.has(k) ? [titles.get(k)!] : [])),
  }));
}

export async function decideSplit(post: PostFn, workId: string, approve: boolean): Promise<DecisionResult> {
  try {
    await post(`/api/work/${workId}/${approve ? 'approve' : 'decline'}-split`);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message ?? String(e) };
  }
}

export function lineage(work: WorkLike, works: Record<string, WorkLike>): Lineage {
  const ref = (id: string): WorkRef[] => {
    const w = works[id];
    return w ? [{ id: w.id, title: w.title ?? '', status: w.status ?? '' }] : [];
  };
  const p = work.parentId ? works[work.parentId] : undefined;
  return {
    parent: p ? { id: p.id, title: p.title ?? '' } : undefined,
    children: (work.children ?? []).flatMap((c) => ref(c.workId)),
    waitingOn: (work.dependsOn ?? []).flatMap(ref).filter((d) => d.status !== 'done'),
  };
}
