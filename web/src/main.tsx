import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { useFactory, useHashRoute } from './api';
import { Badge } from './components/ui';
import { Agents } from './views/Agents';
import { Backlog } from './views/Backlog';
import { Command } from './views/Command';
import { Ledger } from './views/Ledger';
import { Run } from './views/Run';
import { Setup } from './views/Setup';
import { Work } from './views/Work';
import './styles.css';

const NAV = [
  ['command', 'Command', '◈'],
  ['setup', 'Setup', '◎'],
  ['work', 'Work', '✎'],
  ['backlog', 'Backlog', '☰'],
  ['runs', 'Runs', '▶'],
  ['ledger', 'Ledger', '⛓'],
  ['agents', 'Agents', '⌬'],
] as const;

function Runs({ state, go }: { state: any; go: (p: string) => void }) {
  const runs = Object.values<any>(state.runs).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return (
    <section className="panel">
      <header className="panel-h"><h3>Runs</h3></header>
      <table className="runs-table"><thead><tr><th>run</th><th>work</th><th>track</th><th>status</th><th>stages</th><th>trips</th><th>audit</th></tr></thead>
        <tbody>{runs.map((r) => (
          <tr key={r.id} onClick={() => go(`runs/${r.id}`)}>
            <td className="mono">{r.id}</td><td>{r.title}</td><td><Badge tone="violet">{r.track}</Badge></td>
            <td><Badge tone={r.declined ? 'amber' : r.status === 'completed' ? 'green' : r.status === 'running' ? 'cyan' : r.status === 'awaiting-approval' ? 'amber' : 'red'}>{r.declined ? 'declined' : r.status}</Badge></td>
            <td>{r.stages.length}</td><td>{r.trips.length}</td><td>{r.audit ? `${r.audit.overall}/100` : '—'}</td>
          </tr>
        ))}</tbody>
      </table>
    </section>
  );
}

function App() {
  const { state, feed, connected } = useFactory();
  const [route, go] = useHashRoute();
  if (!state) return <div className="boot">Connecting to factory…</div>;
  const [page] = route;
  const pageBase = page.split('?')[0];
  const ledgerStream = page.startsWith('ledger?stream=') ? decodeURIComponent(page.split('=')[1]) : undefined;
  const awaiting = Object.values<any>(state.runs).filter((r) => r.status === 'awaiting-approval').length + Object.values<any>(state.works).filter((w) => w.status === 'awaiting-approval').length;

  return (
    <div className="shell">
      <aside className="side">
        <div className="brand"><span className="brand-dot" /> lights<strong>Off</strong></div>
        <div className="brand-sub">dark factory</div>
        <nav>
          {NAV.map(([key, label, glyph]) => (
            <a key={key} className={pageBase === key ? 'on' : ''} onClick={() => go(key)}>
              <span className="nav-g">{glyph}</span>{label}
              {key === 'setup' && state.setup.status !== 'verified' && <span className="nav-dot amber" />}
              {key === 'work' && awaiting > 0 && <span className="nav-count">{awaiting}</span>}
              {key === 'command' && state.kpis.tripwires > 0 && <span className="nav-dot red" />}
            </a>
          ))}
        </nav>
        <div className="side-foot">
          <div className={`conn ${connected ? 'on' : ''}`}>{connected ? 'live' : 'offline'}</div>
          <div className="mono xs dim">ledger #{state.head.seq}</div>
          <div className="mono xs dim">{state.head.hash.slice(0, 16)}</div>
          {state.readOnly && <Badge tone="red">READ-ONLY: chain broken</Badge>}
        </div>
      </aside>
      <main className="main">
        {pageBase === 'command' && <Command state={state} feed={feed} go={go} />}
        {pageBase === 'setup' && <Setup state={state} />}
        {pageBase === 'work' && <Work state={state} route={route} go={go} />}
        {pageBase === 'backlog' && <Backlog state={state} go={go} />}
        {pageBase === 'runs' && (route[1] ? <Run state={state} id={route[1]} go={go} /> : <Runs state={state} go={go} />)}
        {pageBase === 'ledger' && <Ledger feed={feed} initialStream={ledgerStream} />}
        {pageBase === 'agents' && <Agents state={state} />}
      </main>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
