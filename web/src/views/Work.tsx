import { useState } from 'react';
import { post, timeOf } from '../api';
import { Badge, Empty, Meter, Panel, statusTone } from '../components/ui';
import { decideSplit, lineage, splitRows } from '../split';
import { Chat } from './Setup';

type Kind = '' | 'tests-only';

function FromIssue({ repoId, kind, onCreated }: { repoId: string | undefined; kind: Kind; onCreated: (id: string) => void }) {
  const [issue, setIssue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const start = async () => {
    const text = issue.trim();
    if (!text || busy) return;
    setBusy(true); setError('');
    try { const { id } = await post('/api/work/from-issue', { repoId, issue: text, ...(kind === 'tests-only' ? { kind } : {}) }); setIssue(''); onCreated(id); }
    catch (e: any) { setError(e?.message ?? String(e)); }
    finally { setBusy(false); }
  };
  return (
    <label>From issue <span className="xs dim">(optional)</span>
      <div className="row">
        <input value={issue} onChange={(e) => setIssue(e.target.value)} placeholder="#42 or https://github.com/o/r/issues/42" />
        <button className="btn" disabled={busy || !issue.trim()} onClick={start}>Start</button>
      </div>
      {error && <span className="xs no">{error}</span>}
    </label>
  );
}

function IssueNote({ issue }: { issue?: { number: number; url: string; injection?: string[] } }) {
  if (!issue) return null;
  return (
    <div className="xs">
      <a href={issue.url} target="_blank" rel="noreferrer">Issue #{issue.number}</a>
      {(issue.injection?.length ?? 0) > 0 && <> <Badge tone="amber">Warning: the issue text contains prompt-injection markers</Badge></>}
    </div>
  );
}

function NewWork({ state, onCreated }: { state: any; onCreated: (id: string) => void }) {
  const repos = state.setup.manifest?.repos ?? [];
  const [title, setTitle] = useState('');
  const [request, setRequest] = useState('');
  const [repoId, setRepoId] = useState('');
  const [mode, setMode] = useState<'request' | 'spec'>('request');
  const [grants, setGrants] = useState('');
  const [kind, setKind] = useState<Kind>('');
  const [busy, setBusy] = useState(false);
  const created = (id: string) => { setKind(''); onCreated(id); };
  return (
    <Panel title="New work">
      <div className="form">
        <label>Title<input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add slugify(text) to textkit" /></label>
        <label>Target repository
          <select value={repoId} onChange={(e) => setRepoId(e.target.value)}>
            <option value="">{repos.length ? 'Select…' : 'No verified repos: complete Setup'}</option>
            {repos.map((r: any) => <option key={r.id} value={r.id}>{r.name}  ·  {r.location}</option>)}
          </select>
          <span className="xs dim">Add more on the <a href="#/setup">Setup</a> page.</span>
        </label>
        <label>Kind of work
          <select value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
            <option value="">New or changed behaviour</option>
            <option value="tests-only">Tests only: the code already works</option>
          </select>
          {kind === 'tests-only' && <span className="xs dim">No source file changes. The factory plants small mistakes in the code, and the new tests must catch at least one that today's tests miss. You approve both the plan and the merge.</span>}
        </label>
        <FromIssue repoId={repoId || repos[0]?.id} kind={kind} onCreated={created} />
        <div className="seg">
          <button className={mode === 'request' ? 'on' : ''} onClick={() => setMode('request')}>I'll write the spec</button>
          <button className={mode === 'spec' ? 'on' : ''} onClick={() => setMode('spec')}>Draft the spec for me</button>
        </div>
        <label>{mode === 'request' ? 'Specification' : 'What do you want?'}
          <textarea rows={9} value={request} onChange={(e) => setRequest(e.target.value)} placeholder={mode === 'request' ? 'Problem statement…\n\n- Given … when … then …\n\nNon-goals: …\nConstraints: …' : 'Describe the feature in a sentence or two. The Spec Writer drafts Gherkin acceptance criteria for you to accept.'} />
        </label>
        <label>Grant paths <span className="xs dim">(optional)</span>
          <input value={grants} onChange={(e) => setGrants(e.target.value)} placeholder=".github/workflows/**, biome.json" />
          <span className="xs dim">Comma-separated globs this item may change beyond the repo's source folders, protected paths included. A grant always needs your plan approval. <code>.git</code> and decoys can't be granted.</span>
        </label>
        <button className="btn primary" disabled={busy || !request.trim() || (!repoId && repos.length > 1)} onClick={async () => {
          setBusy(true);
          try { const { id } = await post('/api/work', { title: title || request.split('\n')[0].slice(0, 60), request, repoId: repoId || repos[0]?.id, mode, grants: grants.split(',').map((g) => g.trim()).filter(Boolean), ...(kind === 'tests-only' ? { kind } : {}) }); created(id); setTitle(''); setRequest(''); setGrants(''); } finally { setBusy(false); }
        }}>Submit to Supervisor</button>
      </div>
    </Panel>
  );
}

function ProposedSplit({ w }: { w: any }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const decide = async (approve: boolean) => {
    setBusy(true); setError('');
    const result = await decideSplit(post, w.id, approve);
    if (!result.ok) setError(result.error);
    setBusy(false);
  };
  return (
    <Panel title="Proposed split">
      {splitRows(w.split?.items ?? []).map((r) => (
        <div key={r.key}>
          <strong>{r.title}</strong>
          {r.buildsOn.length > 0 && <span className="xs dim"> · builds on {r.buildsOn.join(', ')}</span>}
          <details><summary className="xs">Request</summary><div className="xs" style={{ whiteSpace: 'pre-wrap' }}>{r.request}</div></details>
        </div>
      ))}
      <div className="row">
        <button className="btn primary" disabled={busy} onClick={() => decide(true)}>Approve split</button>
        <button className="btn" disabled={busy} onClick={() => decide(false)}>Decline</button>
      </div>
      {error && <span className="xs no">{error}</span>}
    </Panel>
  );
}

function SplitLineage({ w, works, go }: { w: any; works: Record<string, any>; go: (p: string) => void }) {
  const { parent, children, waitingOn } = lineage(w, works);
  const blocked = w.status === 'blocked' && waitingOn.length > 0;
  if (!parent && children.length === 0 && !blocked) return null;
  return (
    <Panel title="Split">
      {parent && <div className="xs">Parent: <a onClick={() => go(`work/${parent.id}`)}>{parent.title}</a></div>}
      {children.map((c) => <div key={c.id}><a onClick={() => go(`work/${c.id}`)}>{c.title}</a> <Badge tone={statusTone(c.status)}>{c.status}</Badge></div>)}
      {blocked && (
        <div className="xs">Waiting on:
          <ul>{waitingOn.map((d) => <li key={d.id}><a onClick={() => go(`work/${d.id}`)}>{d.title}</a> <Badge tone={statusTone(d.status)}>{d.status}</Badge></li>)}</ul>
        </div>
      )}
    </Panel>
  );
}

function WorkDetail({ w, works, go }: { w: any; works: Record<string, any>; go: (p: string) => void }) {
  const last = w.messages.at(-1);
  const busy = last?.from === 'user' || w.status === 'scoping';
  return (
    <div className="grid-2 narrow-right">
      <Panel title={<>{w.title} <Badge tone={statusTone(w.status)}>{w.status}</Badge>{w.kind === 'tests-only' && <> <Badge tone="amber">tests only</Badge></>}</>}>
        <IssueNote issue={w.issue} />
        <Chat messages={w.messages} busy={busy && !['done', 'failed', 'halted', 'running', 'queued', 'rejected', 'split-proposed', 'split', 'blocked'].includes(w.status)} placeholder="Answer the Supervisor's questions, or say “draft the spec”…" onSend={(text) => post(`/api/work/${w.id}/reply`, { text })} />
      </Panel>
      <div className="stack">
        {w.status === 'split-proposed' && <ProposedSplit w={w} />}
        {w.status === 'splitting' && <Empty>The Architect is proposing a split…</Empty>}
        <SplitLineage w={w} works={works} go={go} />
        <Panel title="Supervisor assessment">
          {w.scope ? (
            <>
              <div className="kv"><span>Scope readiness</span><strong>{w.scope.score}/100</strong></div>
              <Meter value={w.scope.score} tone={w.scope.ready ? 'green' : 'amber'} />
              {w.scope.missing?.length > 0 && <div className="xs dim">missing: {w.scope.missing.join(', ')}</div>}
            </>
          ) : <Empty>{w.status === 'blocked' ? 'Assessed once the work it builds on is done.' : w.status === 'split' ? 'Split into the work items above.' : 'Assessing…'}</Empty>}
          {w.complexity && (
            <>
              <div className="kv"><span>Complexity</span><strong>{w.complexity.score}/10 · <Badge tone="violet">track {w.complexity.track}</Badge></strong></div>
              <Meter value={w.complexity.score} max={10} tone={w.complexity.score > 6 ? 'red' : w.complexity.score > 4 ? 'amber' : 'green'} />
              <ul className="xs factors">{w.complexity.factors.map((f: any, i: number) => <li key={i}>+{f.weight} {f.name} <span className="dim">({f.evidence})</span></li>)}</ul>
            </>
          )}
        </Panel>
        {w.plan && (
          <Panel title="Plan">
            <div className="chips">{w.plan.stages.map((s: string) => <Badge key={s} tone="sky">{s} {w.plan.drivers[s] ? `· ${w.plan.drivers[s]}` : ''}</Badge>)}</div>
            <div className="xs dim">≤ {w.plan.maxSlices} slice(s) · ≤ {w.plan.budgets.maxChangedLines} lines / {w.plan.budgets.maxFiles} files per PR</div>
            {w.status === 'awaiting-approval' && <button className="btn primary" onClick={() => post(`/api/work/${w.id}/approve`)}>Approve plan & dispatch</button>}
            {w.status === 'awaiting-approval' && <button className="btn" onClick={() => post(`/api/work/${w.id}/decline`)}>Decline plan</button>}
          </Panel>
        )}
        {w.spec && !w.specAccepted && (
          <Panel title="Drafted spec">
            <div className="xs dim">{w.spec.acceptanceCriteria.length} acceptance criteria</div>
            <button className="btn primary" onClick={() => post(`/api/work/${w.id}/accept-spec`)}>Accept spec</button>
          </Panel>
        )}
        {!w.spec && w.status === 'needs-info' && (
          <Panel title="Stuck?"><button className="btn" onClick={() => post(`/api/work/${w.id}/draft-spec`)}>Ask the Spec Writer to draft it</button></Panel>
        )}
        {w.runIds.length > 0 && (
          <Panel title="Runs">{w.runIds.map((id: string) => <div key={id}><a onClick={() => go(`runs/${id}`)} className="mono">{id}</a></div>)}</Panel>
        )}
      </div>
    </div>
  );
}

export function Work({ state, route, go }: { state: any; route: string[]; go: (p: string) => void }) {
  const works = Object.values<any>(state.works).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const selected = route[1] ? state.works[route[1]] : undefined;
  return (
    <div className="grid-work">
      <Panel title="Work items" right={<button className="btn ghost" onClick={() => go('work')}>+ New</button>} className="work-list">
        {works.length === 0 && <Empty>Nothing yet.</Empty>}
        {works.map((w) => (
          <div key={w.id} className={`list-item ${selected?.id === w.id ? 'sel' : ''}`} onClick={() => go(`work/${w.id}`)}>
            <div className="li-title">{w.title}</div>
            <div className="li-sub"><Badge tone={statusTone(w.status)}>{w.status}</Badge><span className="dim xs">{timeOf(w.createdAt)}</span></div>
          </div>
        ))}
      </Panel>
      <div>{selected ? <WorkDetail w={selected} works={state.works} go={go} /> : <NewWork state={state} onCreated={(id) => go(`work/${id}`)} />}</div>
    </div>
  );
}
