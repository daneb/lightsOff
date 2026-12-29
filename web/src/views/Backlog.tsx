import { useCallback, useEffect, useState } from 'react';
import { ApiError, get, post } from '../api';
import { Badge, Empty, Panel } from '../components/ui';
import { onGithub, openWork, pickerView, type PickerStatus } from '../picker';
import { singleFlight } from '../single-flight';

interface BacklogItem { number: number; url: string; title: string; labels: string[]; triaged: boolean; type?: string; priority?: string; size?: string }
interface TriageResult { number: number; status: string; labelsAdded: string[]; error?: string }

const TRIAGE_LIMIT = 20;
const messageOf = (e: unknown) => (e as Error)?.message ?? String(e);

export function Backlog({ state, go }: { state: any; go: (p: string) => void }) {
  const repos: any[] = state.setup.manifest?.repos ?? [];
  const [picked, setPicked] = useState('');
  const repoId: string | undefined = picked || repos[0]?.id;

  return (
    <Panel title="Backlog">
      <div className="form">
        <label>Repository
          <select value={repoId ?? ''} onChange={(e) => setPicked(e.target.value)}>
            {repos.length === 0 && <option value="">No verified repos: complete Setup</option>}
            {repos.map((r) => <option key={r.id} value={r.id}>{r.name}  ·  {r.location}</option>)}
          </select>
        </label>
      </div>
      {repoId && state.picker && <PickerBar status={state.picker} repoId={repoId} github={onGithub(repos.find((r) => r.id === repoId)?.location ?? '')} go={go} />}
      {repoId && <RepoBacklog key={repoId} repoId={repoId} state={state} go={go} />}
    </Panel>
  );
}

function PickerBar({ status, repoId, github, go }: { status: PickerStatus; repoId: string; github: boolean; go: (p: string) => void }) {
  const [error, setError] = useState('');
  const time = status.last ? new Date(status.last.at).toLocaleString() : '';
  const view = pickerView(status, repoId, time, github);
  const act = async (action: 'pause' | 'resume') => {
    setError('');
    try { await post(`/api/picker/${action}`); }
    catch (e) { setError(messageOf(e)); }
  };

  return (
    <div>
      <strong>{view.title}</strong> {view.text}{' '}
      {view.workId && <button className="btn" onClick={() => go(`work/${view.workId}`)}>Open</button>}{' '}
      {view.action && <button className="btn" onClick={() => act(view.action!)}>{view.action === 'pause' ? 'Pause' : 'Resume'}</button>}
      {error && <div className="no">{error}</div>}
    </div>
  );
}

function RepoBacklog({ repoId, state, go }: { repoId: string; state: any; go: (p: string) => void }) {
  const [items, setItems] = useState<BacklogItem[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [startError, setStartError] = useState('');
  const [startOnce] = useState(singleFlight);
  const [starting, setStarting] = useState(false);
  const [triaging, setTriaging] = useState(false);
  const [triageError, setTriageError] = useState('');
  const [results, setResults] = useState<TriageResult[]>([]);

  const load = useCallback(() => {
    setLoadError('');
    get<BacklogItem[]>(`/api/backlog/${repoId}`)
      .then(setItems)
      .catch((e) => { setItems(null); setLoadError(messageOf(e)); });
  }, [repoId]);
  useEffect(() => { load(); }, [load]);

  const start = (it: BacklogItem) => startOnce(async () => {
    setStarting(true); setStartError('');
    try { const { id } = await post('/api/work/from-issue', { repoId, issue: `#${it.number}` }); go(`work/${id}`); }
    catch (e) { setStartError(messageOf(e)); }
    finally { setStarting(false); }
  });

  const triage = async () => {
    if (triaging) return;
    setTriaging(true); setTriageError('');
    try { const { results } = await post<{ repoId: string; results: TriageResult[] }>(`/api/backlog/${repoId}/triage`, { limit: TRIAGE_LIMIT }); setResults(results); load(); }
    catch (e) { setTriageError(e instanceof ApiError && e.status === 409 ? 'A triage is already running' : messageOf(e)); }
    finally { setTriaging(false); }
  };

  return (
    <>
      <div><button className="btn" disabled={triaging} onClick={triage}>{triaging ? 'Triaging…' : 'Triage untriaged'}</button></div>
      {triageError && <div className="xs no">{triageError}</div>}
      {results.length > 0 && (
        <ul className="xs">{results.map((r) => (
          <li key={r.number}>#{r.number} <Badge tone={r.error ? 'red' : 'green'}>{r.status}</Badge> {r.labelsAdded.join(', ')}{r.error && <span className="no"> {r.error}</span>}</li>
        ))}</ul>
      )}
      {startError && <div className="xs no">{startError}</div>}
      {loadError && <div className="xs no">{loadError}</div>}
      {items && items.length === 0 && <Empty>No open issues in this repository's backlog.</Empty>}
      {items && items.length > 0 && (
        <table className="runs-table"><thead><tr><th>#</th><th>title</th><th>type</th><th>priority</th><th>size</th><th>labels</th><th /></tr></thead>
          <tbody>{items.map((it) => {
            const open = openWork(state.works, repoId, it.number);
            return (
            <tr key={it.number}>
              <td className="mono"><a href={it.url} target="_blank" rel="noreferrer">#{it.number}</a></td>
              <td>{it.title}</td><td>{it.type ?? '—'}</td><td>{it.priority ?? '—'}</td><td>{it.size ?? '—'}</td>
              <td>{it.labels.map((l) => <Badge key={l}>{l}</Badge>)}</td>
              <td>{open
                ? <button className="btn" onClick={() => go(`work/${open}`)}>Open</button>
                : <button className="btn" disabled={starting} onClick={() => start(it)}>Start</button>}</td>
            </tr>
            );
          })}</tbody>
        </table>
      )}
    </>
  );
}
