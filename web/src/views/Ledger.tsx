import { useEffect, useMemo, useState } from 'react';
import { get, timeOf, type LedgerEvent } from '../api';
import { FullText } from '../components/FullText';
import { Badge, Json, Panel } from '../components/ui';
import { fullTextHash } from '../full-text';
import { feedLine } from './Command';

export function Ledger({ feed, initialStream }: { feed: LedgerEvent[]; initialStream?: string }) {
  const [events, setEvents] = useState<LedgerEvent[]>([]);
  const [stream, setStream] = useState(initialStream ?? '');
  const [type, setType] = useState('');
  const [sel, setSel] = useState<LedgerEvent | null>(null);
  const [verify, setVerify] = useState<any>(null);

  useEffect(() => {
    const q = stream ? `/api/ledger?stream=${encodeURIComponent(stream)}` : '/api/ledger?limit=500';
    get<LedgerEvent[]>(q).then((e) => setEvents(e.reverse()));
  }, [stream, feed.length > 0 ? feed[0].seq : 0]);

  const shown = useMemo(() => events.filter((e) => !type || e.type.includes(type)), [events, type]);

  return (
    <div className="grid-2 wide-left">
      <Panel title="Immutable ledger" right={<>
        {verify && <Badge tone={verify.ok ? 'green' : 'red'}>{verify.ok ? `chain intact · ${verify.count} events` : `BROKEN at #${verify.brokenAt}: ${verify.reason}`}</Badge>}{' '}
        <button className="btn" onClick={() => get('/api/ledger/verify').then(setVerify)}>Verify chain</button>
      </>}>
        <div className="row">
          <input placeholder="stream (e.g. env, work:wk_…, run:*)" value={stream} onChange={(e) => setStream(e.target.value)} />
          <input placeholder="type filter (e.g. gate, tripwire)" value={type} onChange={(e) => setType(e.target.value)} />
        </div>
        <div className="ledger-table">
          <table>
            <thead><tr><th>#</th><th>time</th><th>stream</th><th>type</th><th>actor</th><th>summary</th><th>hash</th></tr></thead>
            <tbody>
              {shown.map((e) => (
                <tr key={e.seq} className={sel?.seq === e.seq ? 'sel' : ''} onClick={() => setSel(e)}>
                  <td className="mono dim">{e.seq}</td>
                  <td className="mono dim">{timeOf(e.ts)}</td>
                  <td className="mono">{e.stream.slice(0, 22)}</td>
                  <td className="mono">{e.type}</td>
                  <td className="dim">{e.actor}</td>
                  <td className="ellip">{feedLine(e)}</td>
                  <td className="mono dim">{e.hash.slice(0, 8)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <Panel title={sel ? `#${sel.seq} ${sel.type}` : 'Event'}>
        {sel ? (
          <>
            <div className="kv xs"><span>hash</span><span className="mono">{sel.hash}</span></div>
            <div className="kv xs"><span>prev</span><span className="mono">{sel.prevHash}</span></div>
            <div className="kv xs"><span>actor</span><span>{sel.actor}</span></div>
            {fullTextHash(sel.payload) && <div className="xs"><span className="dim">full text</span><FullText key={sel.seq} hash={fullTextHash(sel.payload)!} /></div>}
            <Json value={sel.payload} />
          </>
        ) : <p className="dim xs">Select an event. Each entry hashes its payload and links to the previous one. UPDATE and DELETE are rejected at the database level.</p>}
      </Panel>
    </div>
  );
}
