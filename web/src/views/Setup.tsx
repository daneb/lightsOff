import { useEffect, useRef, useState } from 'react';
import { post, timeOf } from '../api';
import { Badge, Empty, Md, Panel, statusTone } from '../components/ui';

export function Chat({ messages, onSend, placeholder, busy }: { messages: { from: string; text: string; ts: string }[]; onSend: (t: string) => Promise<void>; placeholder: string; busy?: boolean }) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages.length]);
  const send = async () => {
    if (!text.trim()) return;
    setSending(true);
    setError('');
    try { await onSend(text); setText(''); } catch (e) { setError(`Not sent: ${(e as Error).message ?? e}`); } finally { setSending(false); }
  };
  return (
    <div className="chat">
      <div className="chat-log">
        {messages.map((m, i) => (
          <div key={i} className={`msg ${m.from === 'user' ? 'me' : 'agent'}`}>
            <div className="msg-from">{m.from} · {timeOf(m.ts)}</div>
            <Md text={m.text} />
          </div>
        ))}
        {busy && <div className="msg agent typing"><span /><span /><span /></div>}
        <div ref={end} />
      </div>
      {error && <div className="banner red" role="alert">{error}</div>}
      <div className="chat-in">
        <textarea value={text} placeholder={placeholder} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send(); }} rows={3} />
        <button className="btn primary" disabled={sending || !text.trim()} onClick={send}>Send ⌘↵</button>
      </div>
    </div>
  );
}

function Repositories({ s }: { s: any }) {
  const [location, setLocation] = useState('');
  const [testCommand, setTestCommand] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const repos: any[] = s.draft?.repos ?? [];
  const verified = new Set((s.manifest?.repos ?? []).map((r: any) => r.id));
  const probing = s.status === 'probing';
  const statusOf = (id: string) => {
    const mine = s.probes.filter((p: any) => p.target === id);
    if (probing && !mine.some((p: any) => p.id === 'baseline-tests' || !p.ok)) return { tone: 'amber', label: 'probing…' };
    if (mine.some((p: any) => p.required && !p.ok)) return { tone: 'red', label: mine.find((p: any) => p.required && !p.ok).id + ' failed' };
    if (verified.has(id)) return { tone: 'green', label: 'verified' };
    return { tone: 'amber', label: 'not verified yet' };
  };
  const add = async () => {
    setBusy(true); setErr('');
    try { await post('/api/setup/repos', { location, testCommand }); setLocation(''); setTestCommand(''); } catch (e) { setErr(String((e as Error).message ?? e)); } finally { setBusy(false); }
  };
  const remove = async (id: string) => {
    if (!confirm(`Remove ${id} from the landscape? Its mirror stays on disk; work already done is kept in the ledger.`)) return;
    try { await post(`/api/setup/repos/${encodeURIComponent(id)}/remove`); } catch (e) { setErr(String((e as Error).message ?? e)); }
  };
  return (
    <Panel title={<>Repositories <Badge>{repos.length}</Badge></>}>
      {repos.length === 0 && <Empty>No repositories yet.</Empty>}
      {repos.map((r) => {
        const st = statusOf(r.id);
        return (
          <div key={r.id} className="probe">
            <span className={`dot ${st.tone}`} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div><strong>{r.id}</strong> <span className="xs dim">{st.label}</span>{r.localNetwork && <> <Badge tone="amber">local network allowed</Badge></>}</div>
              <div className="xs dim mono" style={{ overflowWrap: 'anywhere' }}>{r.location}{r.testCommand ? `  ·  ${r.testCommand}` : ''}</div>
            </div>
            <button className="btn ghost" disabled={probing} title={`Remove ${r.id}`} aria-label={`Remove ${r.id}`} onClick={() => remove(r.id)}>Remove</button>
          </div>
        );
      })}
      <div className="form" style={{ marginTop: 12 }}>
        <label>Add a repository
          <input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="/Users/you/code/project  or  https://github.com/org/repo" onKeyDown={(e) => { if (e.key === 'Enter' && location.trim()) void add(); }} />
        </label>
        <label>Test command (optional, detected if empty)
          <input value={testCommand} onChange={(e) => setTestCommand(e.target.value)} placeholder="npm test" />
        </label>
        {err && <div className="banner red">{err}</div>}
        <div className="row">
          <button className="btn primary" disabled={busy || probing || !location.trim()} onClick={add}>{probing ? 'Probing…' : 'Add and verify'}</button>
          <span className="xs dim">Cloned into a factory-owned mirror. Your checkout is never touched. Needs a green baseline.</span>
        </div>
      </div>
    </Panel>
  );
}

export function Setup({ state }: { state: any }) {
  const s = state.setup;
  const [draftText, setDraftText] = useState('');
  const [editing, setEditing] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => { if (!editing) setDraftText(JSON.stringify(s.draft ?? {}, null, 2)); }, [s.draft, editing]);
  const last = s.messages.at(-1);
  const busy = s.status === 'probing' || (last?.from === 'user');

  return (
    <div className="grid-2">
      <Panel title={<>Analyst <Badge tone={statusTone(s.status)}>{s.status}</Badge></>} right={s.status === 'not-started' ? null : <button className="btn ghost" onClick={() => post('/api/setup/start')}>Restart interview</button>}>
        {s.status === 'not-started' ? (
          <div className="hero">
            <div className="hero-glyph">◎</div>
            <h2>Describe your landscape</h2>
            <p>The Analyst interviews you about drivers, repositories, access and guard rails, then <strong>proves</strong> each claim with probes: SSO, repo access, mirror clone and a green baseline test run. Credentials are recorded by reference only.</p>
            <button className="btn primary lg" onClick={() => post('/api/setup/start')}>Start setup</button>
          </div>
        ) : (
          <Chat messages={s.messages} busy={busy} placeholder="Answer the Analyst…" onSend={(text) => post('/api/setup/answer', { text })} />
        )}
      </Panel>
      <div className="stack">
        {s.status !== 'not-started' && <Repositories s={s} />}
        <Panel title="Probes" right={<button className="btn" disabled={!s.draft || s.status === 'probing'} onClick={() => post('/api/setup/verify')}>{s.status === 'probing' ? 'Probing…' : 'Re-verify'}</button>}>
          {s.probes.length === 0 && <Empty>Probes run after the interview.</Empty>}
          {s.probes.map((p: any, i: number) => (
            <div key={i} className="probe">
              <span className={`dot ${p.ok ? 'green' : p.required ? 'red' : 'amber'}`} />
              <div>
                <div><strong>{p.id}</strong> <span className="mono dim">{p.target}</span></div>
                <div className="xs dim"><Md text={p.detail} /></div>
                {!p.ok && p.hint && <div className="xs"><Md text={p.hint} /></div>}
                {p.output && <details className="xs"><summary className="dim">output</summary><pre className="md-pre">{p.output}</pre></details>}
              </div>
            </div>
          ))}
        </Panel>
        <Panel title="Environment manifest" right={editing ? <><button className="btn ghost" onClick={() => setEditing(false)}>Cancel</button> <button className="btn primary" onClick={async () => { try { await post('/api/setup/draft', { draft: JSON.parse(draftText) }); setEditing(false); setErr(''); } catch (e) { setErr(String(e)); } }}>Save draft</button></> : <button className="btn ghost" disabled={!s.draft} onClick={() => setEditing(true)}>Edit</button>}>
          <p className="xs dim">Secrets are never stored, only references (e.g. <code>gh-cli@github.com</code>, <code>ssh-agent</code>). Edits are new ledger events.</p>
          {err && <div className="banner red">{err}</div>}
          <textarea className="code-edit" readOnly={!editing} value={draftText} onChange={(e) => setDraftText(e.target.value)} spellCheck={false} />
        </Panel>
      </div>
    </div>
  );
}
