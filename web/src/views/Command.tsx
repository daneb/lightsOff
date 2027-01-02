import { elapsed, post, runDuration, timeOf, useNow, type LedgerEvent } from '../api';
import { Pipeline } from '../components/Pipeline';
import { Badge, Empty, formatUsd, Meter, Panel, ROLE_META, Stat, statusTone } from '../components/ui';
import { holdBanner } from '../hold';

const FEED_TONE: Record<string, string> = { 'tripwire.tripped': 'red', 'gate.evaluated': 'sky', 'stage.started': 'cyan', 'stage.completed': 'green', 'stage.failed': 'red', 'contract.issued': 'violet', 'run.halted': 'red', 'audit.report': 'violet', 'agent.telemetry': 'muted' };

export function feedLine(e: LedgerEvent): string {
  const p = e.payload ?? {};
  switch (e.type) {
    case 'agent.telemetry': return `${p.attributes?.['agent.role'] ?? ''} ${p.name}${p.attributes?.['tool.name'] ? ` ${p.attributes['tool.name']}` : ''}${p.attributes?.['tool.input'] ? ` ${p.attributes['tool.input']}` : ''}${p.attributes?.text ? `: ${String(p.attributes.text)}` : ''}`;
    case 'gate.evaluated': return `${p.passed ? '✓' : '✗'} ${p.gate} · ${p.detail}`;
    case 'tripwire.tripped': return `⚠ ${p.id} (${p.severity}) ${p.message}`;
    case 'contract.issued': return `${p.role} ← ${p.contract?.contractId} via ${p.driver}`;
    case 'stage.started': case 'stage.completed': case 'stage.failed': return `${p.role}${p.sliceId ? ` [${p.sliceId}]` : ''}${p.error ? ` · ${p.error}` : ''}`;
    case 'env.message': case 'work.message': return `${p.from}: ${String(p.text).replace(/\*\*/g, '').slice(0, 90)}`;
    case 'env.probe.result': return `${p.ok ? '✓' : '✗'} probe ${p.id} ${p.target}`;
    default: return p.reason ?? p.title ?? p.status ?? '';
  }
}

export function Command({ state, feed, go }: { state: any; feed: LedgerEvent[]; go: (p: string) => void }) {
  useNow();
  const runs = Object.values<any>(state.runs).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const active = runs.filter((r) => r.status === 'running' || r.status === 'awaiting-approval');
  const liveAgents = active.flatMap((r) => r.stages.filter((s: any) => s.status === 'running').map((s: any) => ({ ...s, run: r })));
  const trips = runs.flatMap((r) => r.trips.map((t: any) => ({ ...t, runId: r.id, ack: r.acknowledged }))).sort((a, b) => b.ts.localeCompare(a.ts));
  const k = state.kpis;
  const gateRate = k.gatesPassed + k.gatesFailed ? Math.round((k.gatesPassed / (k.gatesPassed + k.gatesFailed)) * 100) : 100;
  const budget = state.setup.manifest?.constraints?.maxChangedLines ?? state.config?.budgets?.maxChangedLines ?? 200;
  const hold = state.quotaHold ? holdBanner(state.quotaHoldKind, new Date(state.quotaHold).toLocaleTimeString()) : null;

  return (
    <div className="grid-command">
      <div className="kpis">
        <Stat label="Active runs" value={active.length} sub={`${k.runs} total · ${k.completed} completed`} tone="cyan" />
        <Stat label="Live agents" value={liveAgents.length} sub="isolated, contracted" tone="violet" />
        <Stat label="Gate pass rate" value={`${gateRate}%`} sub={`${k.gatesPassed} passed · ${k.gatesFailed} failed`} tone={gateRate > 90 ? 'green' : 'amber'} />
        <Stat label="Avg PR size" value={`${k.avgPrLines || 0}`} sub={<><Meter value={k.avgPrLines || 0} max={budget} tone="green" /> budget {budget} lines</>} tone="green" />
        <Stat label="Tripwires" value={k.tripwires} sub={`${k.halted} run(s) halted`} tone={k.tripwires ? 'red' : 'muted'} />
        <Stat label="Spend" value={`$${k.costUsd.toFixed(2)}`} sub={`${k.events} ledger events`} tone="muted" />
      </div>

      {state.setup.status !== 'verified' && (
        <div className="banner amber" onClick={() => go('setup')}>
          <strong>Landscape not verified.</strong> Talk to the Analyst in <u>Setup</u> before agents can work.
        </div>
      )}

      {hold && (
        <div className="banner amber" role="status">
          <strong>{hold.title}</strong> {hold.text}{' '}
          {hold.link && <><a href={hold.link.href} target="_blank" rel="noreferrer">{hold.link.label}</a>{' '}</>}
          <button className="btn" onClick={() => post('/api/quota/release').catch(() => {})}>Resume queue</button>
        </div>
      )}

      <Panel title="Factory floor" right={<Badge tone="muted">{runs.length} runs</Badge>} className="floor">
        {runs.length === 0 && <Empty>No runs yet. Submit work in <a onClick={() => go('work')}>Work</a>.</Empty>}
        {runs.slice(0, 8).map((r) => (
          <div key={r.id} className="floor-row" onClick={() => go(`runs/${r.id}`)}>
            <div className="floor-meta">
              <div className="floor-title">{r.title || r.workId}</div>
              <div className="floor-sub">
                <Badge tone={statusTone(r.status)}>{r.status}</Badge>
                <Badge tone="violet">track {r.track}</Badge>
                <span className="mono dim">{r.repoId}</span>
                <span className="dim">{runDuration(r)} · {formatUsd(r.costUsd)}</span>
              </div>
            </div>
            <Pipeline run={r} />
          </div>
        ))}
      </Panel>

      <Panel title={<>Live agents <span className={`pulse-dot ${liveAgents.length ? 'on' : ''}`} /></>} className="agents">
        {liveAgents.length === 0 && <Empty>All stations idle.</Empty>}
        <div className="agent-grid">
          {liveAgents.map((a) => {
            const meta = ROLE_META[a.role];
            return (
              <div key={a.stageId} className="agent-card" style={{ ['--c' as any]: meta?.color }} onClick={() => go(`runs/${a.run.id}`)}>
                <div className="agent-h">
                  <span className="agent-glyph">{meta?.glyph}</span>
                  <div>
                    <div className="agent-role">{meta?.label ?? a.role}{a.sliceId ? ` · ${a.sliceId}` : ''}</div>
                    <div className="mono dim xs">{a.contractId} · {a.driver}</div>
                  </div>
                  <span className="agent-time">{elapsed(a.startedAt)}</span>
                </div>
                <div className="agent-stats">
                  <span>{a.tools} tools</span><span>{(a.tokens.input + a.tokens.output).toLocaleString()} tok</span><span>{a.trips.length} trips</span>
                </div>
                <div className="agent-activity">
                  {a.activity.slice(-4).map((x: any, i: number) => <div key={i} className="mono xs" title={x.text}>› {x.text}</div>)}
                </div>
              </div>
            );
          })}
        </div>
      </Panel>

      <Panel title="Tripwires" right={<Badge tone={trips.length ? 'red' : 'green'}>{trips.length ? `${trips.length} fired` : 'quiet'}</Badge>} className="trips">
        {trips.length === 0 && <Empty>No breakout attempts detected.</Empty>}
        {trips.slice(0, 8).map((t, i) => (
          <div key={i} className={`trip ${t.severity}`} onClick={() => go(`runs/${t.runId}`)}>
            <div><Badge tone={t.severity === 'medium' ? 'amber' : 'red'}>{t.severity}</Badge> <strong>{t.id}</strong> <span className="dim">· {ROLE_META[t.role]?.label ?? t.role}</span></div>
            <div className="xs">{t.message}</div>
            <div className="xs dim">{timeOf(t.ts)} {t.ack ? '· acknowledged' : ''}</div>
          </div>
        ))}
      </Panel>

      <Panel title="Ledger stream" right={<span className="mono xs dim">head {state.head.hash.slice(0, 12)}</span>} className="feed">
        <div className="feed-list">
          {feed.slice(0, 80).map((e) => (
            <div key={e.seq} className={`feed-row ${FEED_TONE[e.type] ?? ''}`}>
              <span className="mono dim">#{e.seq}</span>
              <span className="feed-type">{e.type}</span>
              <span className="feed-text">{feedLine(e)}</span>
            </div>
          ))}
        </div>
      </Panel>
    </div>
  );
}
