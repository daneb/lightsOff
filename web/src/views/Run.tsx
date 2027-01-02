import { useState } from 'react';
import { elapsed, post, runDuration, timeOf, useNow } from '../api';
import { AssessmentPanel } from '../components/AssessmentPanel';
import { FullText } from '../components/FullText';
import { Pipeline } from '../components/Pipeline';
import { cancelRun, isCancellable } from '../cancel';
import { canMarkFalseAlarm, markFalseAlarm } from '../false-alarm';
import { acceptPackages, canAcceptPackages } from '../refused-packages';
import { stopText, stopTitle } from '../stop';
import { Badge, Empty, formatUsd, Json, Md, Meter, Panel, ROLE_META, statusTone } from '../components/ui';

const RESTART_REASON = 'factory restarted during run';

const MERGE_STATUS: Record<string, string> = { 'awaiting-ci': 'Waiting for CI', merged: 'Merged', skipped: 'Left for human review' };

function MergeSection({ m }: { m: { auto: boolean; reasons: string[]; status: string; detail?: string } }) {
  const label = MERGE_STATUS[m.status];
  return (
    <div>
      <div>{m.auto ? 'Auto-merge when CI passes' : 'Needs human review'}</div>
      {!m.auto && m.reasons.length > 0 && <ul className="xs">{m.reasons.map((x) => <li key={x}>{x}</li>)}</ul>}
      {label && <div className="xs"><Badge tone={statusTone(m.status)}>{label}</Badge>{m.detail && <span className="dim"> {m.detail}</span>}</div>}
    </div>
  );
}

/** One tripwire trip; unmarked trips offer a False alarm button. Marked state comes from the projection only. */
function TripRow({ runId, t }: { runId: string; t: any }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const onFalseAlarm = async () => {
    const note = window.prompt('Why is this trip a false alarm? (recorded in the ledger)', '');
    setBusy(true);
    setError('');
    const result = await markFalseAlarm(post, runId, t.seq, note);
    if ('error' in result) setError(result.error);
    setBusy(false);
  };
  return (
    <div className={`trip ${t.severity}`}>
      <Badge tone={t.severity === 'medium' ? 'amber' : 'red'}>{t.severity}</Badge> <strong>{t.id}</strong> {t.message}{' '}
      {canMarkFalseAlarm(t) ? <button className="btn ghost" disabled={busy} onClick={onFalseAlarm}>False alarm</button> : <span className="xs dim">marked as a false alarm</span>}
      {error && <div className="banner red xs">{error}</div>}
    </div>
  );
}

function StageRow({ s, runId }: { s: any; runId: string }) {
  const [open, setOpen] = useState(s.status === 'running' || s.status === 'halted' || s.status === 'failed');
  const meta = ROLE_META[s.role];
  return (
    <div className={`stage ${s.status}`} style={{ ['--c' as any]: meta?.color }}>
      <div className="stage-h" onClick={() => setOpen(!open)}>
        <span className="agent-glyph sm">{meta?.glyph}</span>
        <strong>{meta?.label ?? s.role}</strong>
        {s.sliceId && <Badge tone="muted">{s.sliceId}</Badge>}
        <Badge tone={statusTone(s.status)}>{s.status}</Badge>
        <span className="gates-mini">{s.gates.map((g: any, i: number) => <span key={i} className={`gm ${g.passed ? 'ok' : 'no'}`} title={`${g.gate}: ${g.detail}`} />)}</span>
        <span className="spacer" />
        <span className="xs dim">{s.tools} tools · {(s.tokens.input + s.tokens.output).toLocaleString()} tok · ${s.costUsd.toFixed(3)} · {elapsed(s.startedAt, s.endedAt)}</span>
      </div>
      {open && (
        <div className="stage-b">
          <div className="kv xs"><span>contract</span><span className="mono">{s.contractId} · {s.contractHash?.slice(0, 16)} · driver {s.driver}</span></div>
          {s.error && <div className="banner red xs">{s.error}</div>}
          {s.trips.map((t: any, i: number) => <TripRow key={t.seq ?? i} runId={runId} t={t} />)}
          <table className="gates"><tbody>
            {s.gates.map((g: any, i: number) => <tr key={i}><td>{g.passed ? <span className="ok">✓</span> : <span className="no">✗</span>}</td><td className="mono">{g.gate}</td><td className="dim">{g.detail}</td></tr>)}
          </tbody></table>
          {s.activity.length > 0 && <div className="activity">{s.activity.map((a: any, i: number) => <div key={`${a.ts} ${a.hash ?? i}`} className="mono xs"><span className="dim">{timeOf(a.ts)}</span> {a.name === 'tool.call' ? '⚙' : '›'} {a.text}{a.hash && <FullText hash={a.hash} />}</div>)}</div>}
          {s.output && <details><summary className="xs">{s.outputKind} output</summary><Json value={s.output} /></details>}
        </div>
      )}
    </div>
  );
}

/** Cost, duration and (for ended runs that changed code) cost per changed line. */
function RunMetrics({ r }: { r: any }) {
  const perLine = r.durationMs !== undefined && r.changedLines > 0 ? `${formatUsd(r.costUsd / r.changedLines, 3)}/line` : null;
  return <span className="mono xs dim">{formatUsd(r.costUsd)} · {runDuration(r)}{perLine && ` · ${perLine}`}</span>;
}

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');

/** Design-approval pause: shows the proposed design defensively (any section may be missing or malformed). */
function DesignReview({ runId, design }: { runId: string; design: unknown }) {
  const d = isObj(design) ? design : {};
  const adr = isObj(d.adr) ? d.adr : undefined;
  const risks = Array.isArray(d.risks) ? d.risks.filter(isObj) : [];
  const slices = Array.isArray(d.slices) ? d.slices.filter(isObj) : [];
  return (
    <Panel title="Design review">
      {typeof d.summary === 'string' && <Md text={d.summary} />}
      {adr && (
        <>
          <div className="md-h3">ADR</div>
          {(['context', 'decision', 'consequences'] as const).map((k) => text(adr[k]) && <div key={k} className="kv xs"><span>{k}</span><span>{text(adr[k])}</span></div>)}
        </>
      )}
      {risks.length > 0 && (
        <>
          <div className="md-h3">Risks</div>
          <table className="gates"><tbody>
            {risks.map((x, i) => <tr key={i}><td><Badge tone={statusTone(text(x.severity))}>{text(x.severity)}</Badge></td><td>{text(x.risk)}</td><td className="dim">{text(x.mitigation)}</td></tr>)}
          </tbody></table>
        </>
      )}
      {slices.length > 0 && (
        <>
          <div className="md-h3">Slices</div>
          <table className="gates"><tbody>
            {slices.map((x, i) => <tr key={i}><td className="mono">{text(x.id)}</td><td>{text(x.title)}</td><td className="dim xs">{text(x.estimatedLines) && `~${text(x.estimatedLines)} lines`}</td></tr>)}
          </tbody></table>
        </>
      )}
      <div className="row"><button className="btn primary" onClick={() => post(`/api/runs/${runId}/approve-design`, { ok: true })}>Approve design</button><button className="btn ghost" onClick={() => post(`/api/runs/${runId}/approve-design`, { ok: false })}>Decline design</button></div>
    </Panel>
  );
}

function RefusedPackages({ run, work, go }: { run: any; work: any; go: (p: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const acceptable = canAcceptPackages(run, work);
  const onAccept = async () => {
    setBusy(true);
    setError('');
    const result = await acceptPackages(post, run.id);
    if (result.ok) go('runs/' + result.runId);
    else setError(result.error);
    setBusy(false);
  };
  return (
    <div className="banner amber">
      <strong>New npm packages refused.</strong> The dependency check stopped this run before they were installed.
      <ul>{run.packagesRefused.map((f: string, i: number) => <li key={i}>{f}</li>)}</ul>
      {acceptable && (
        <>
          <div className="xs">If you know these packages are safe, accept them and run the work again. This is recorded in the ledger and holds for this work item only.</div>
          <div className="row"><button className="btn primary" disabled={busy} onClick={onAccept}>Accept packages and run again</button></div>
        </>
      )}
      {error && <div className="xs">{error}</div>}
    </div>
  );
}

export function Run({ state, id, go }: { state: any; id: string; go: (p: string) => void }) {
  useNow();
  const r = state.runs[id];
  const [note, setNote] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState('');
  const [resumeError, setResumeError] = useState('');
  if (!r) return <Empty>Run not found.</Empty>;
  const audit = r.audit;
  const onCancel = async () => {
    const reason = window.prompt('Reason for cancelling this run (optional):', '');
    if (reason === null) return;
    setCancelling(true);
    setCancelError('');
    const result = await cancelRun(post, r.id, reason);
    if (!result.ok) setCancelError(result.error);
    setCancelling(false);
  };
  const resumable = r.abandonReason === RESTART_REASON && !r.supersededBy;
  const resume = async () => {
    setResumeError('');
    try {
      const { runId } = await post<{ runId: string }>(`/api/runs/${r.id}/resume`);
      go(`runs/${runId}`);
    } catch (err) {
      setResumeError((err as Error).message);
    }
  };
  return (
    <div className="stack">
      <Panel title={<>{r.title} <Badge tone={statusTone(r.status)}>{r.status}</Badge> <Badge tone="violet">track {r.track}</Badge></>} right={<span className="mono xs dim">{r.id} · trace {r.traceId.slice(0, 12)} · {elapsed(r.startedAt, r.endedAt)} · ${r.costUsd.toFixed(3)}</span>}>
        <Pipeline run={r} />
        <div className="slices">
          {r.slices.map((s: any) => (
            <div key={s.id} className={`slice ${s.status}`}>
              <div><strong>{s.id}</strong> {s.title}</div>
              <div className="xs dim mono">{s.branch ?? ''}</div>
              <div className="xs">{s.status}{s.changedLines !== undefined ? ` · ${s.changedLines} lines · ${s.files} files` : ''}</div>
              {s.changedLines !== undefined && <Meter value={s.changedLines} max={state.setup.manifest?.constraints?.maxChangedLines ?? state.config?.budgets?.maxChangedLines ?? 200} tone="green" />}
            </div>
          ))}
        </div>
      </Panel>

      {isCancellable(r.status) && (
        <div className="row">
          <button className="btn ghost" disabled={cancelling} onClick={onCancel}>Cancel run</button>
          {cancelError && <div className="banner red xs">{cancelError}</div>}
        </div>
      )}

      {r.status === 'halted' || r.trips.some((t: any) => t.severity === 'critical') ? (
        <div className="banner red">
          <strong>Run halted by tripwire.</strong> {r.haltReason} The workspace is quarantined (read-only) under <code>.factory/quarantine/{r.id}</code>.
          {!r.acknowledged && (
            <div className="row">
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Acknowledgement note (recorded in the ledger)" />
              <button className="btn" onClick={() => post(`/api/runs/${r.id}/acknowledge`, { note: note || 'reviewed' })}>Acknowledge</button>
            </div>
          )}
          {r.acknowledged && <div className="xs">Acknowledged.</div>}
        </div>
      ) : r.status === 'interrupted' ? (
        <div className="banner amber">
          <strong>{stopTitle(r.usageLimit?.kind) ?? 'Interrupted: driver usage limit.'}</strong>
          {r.usageLimit && <> {stopText(r.usageLimit?.kind, r.usageLimit?.stated, r.usageLimit?.resetAt)}</>}
          {r.supersededBy && <> Superseded by <a href={`#runs/${r.supersededBy}`} onClick={(e) => { e.preventDefault(); go(`runs/${r.supersededBy}`); }}>{r.supersededBy}</a>.</>}
        </div>
      ) : r.status === 'failed' && r.haltReason ? <div className="banner red"><strong>Run failed.</strong> {r.haltReason}</div> : null}

      {r.packagesRefused && <RefusedPackages key={r.id} run={r} work={state.works[r.workId]} go={go} />}

      {resumable && (
        <div className="banner amber">
          <strong>Run abandoned:</strong> {r.abandonReason}. Resume it as a new run?
          <div className="row"><button className="btn primary" onClick={resume}>Resume</button></div>
          {resumeError && <div className="xs">{resumeError}</div>}
        </div>
      )}

      {r.status === 'awaiting-approval' && r.pendingApproval?.kind === 'design' ? (
        <DesignReview runId={r.id} design={r.pendingApproval.design} />
      ) : r.status === 'awaiting-approval' && (
        <div className="banner amber">
          <strong>Ready to leave the machine.</strong> All gates passed. Approve pushing the branch(es) and opening {state.setup.manifest?.permissions?.openPr} PR(s)?
          <div className="row"><button className="btn primary" onClick={() => post(`/api/runs/${r.id}/approve-pr`, { ok: true })}>Approve push & PR</button><button className="btn ghost" onClick={() => post(`/api/runs/${r.id}/approve-pr`, { ok: false })}>Keep local</button></div>
        </div>
      )}

      {(r.integration || r.merge) && (
        <Panel title="Integration">
          {r.merge && <MergeSection m={r.merge} />}
          {r.integration && <>
            {r.integration.prUrls?.length ? r.integration.prUrls.map((u: string) => <div key={u}><a href={u} target="_blank" rel="noreferrer">{u}</a></div>) : <div className="xs">Branches kept local in the factory mirror. Pull them into your checkout with:</div>}
            <pre className="json">{r.integration.fetchHint}</pre>
          </>}
        </Panel>
      )}

      <div className="grid-2">
        <Panel title="Stages" right={<span className="xs dim">{r.stages.length} isolated agent sessions</span>}>
          {r.stages.length === 0 && <Empty>Queued…</Empty>}
          {r.stages.map((s: any) => <StageRow key={s.stageId} s={s} runId={r.id} />)}
        </Panel>
        <div className="stack">
          <AssessmentPanel key={r.id} run={r} />
          <Panel title={<>Audit {audit && <Badge tone={audit.overall >= 80 ? 'green' : audit.overall >= 60 ? 'amber' : 'red'}>{audit.overall}/100</Badge>}</>} right={audit && <RunMetrics r={r} />}>
            {!audit ? <Empty>The Auditor reviews the run when it ends.</Empty> : (
              <>
                {audit.dimensions.map((d: any) => (
                  <div key={d.name} className="dim-row">
                    <div className="kv xs"><span>{d.name}</span><strong>{Math.round(d.score)}</strong></div>
                    <Meter value={d.score} tone={d.score >= 80 ? 'green' : d.score >= 60 ? 'amber' : 'red'} />
                    <div className="xs dim">{d.notes}</div>
                  </div>
                ))}
                <div className="chips">
                  <Badge tone={audit.compliance.chainOk ? 'green' : 'red'}>chain {audit.compliance.chainOk ? 'intact' : 'broken'}</Badge>
                  <Badge tone="violet">{audit.compliance.contractsIssued} contracts</Badge>
                  <Badge tone={audit.compliance.stagesWithoutContract ? 'red' : 'green'}>{audit.compliance.stagesWithoutContract} uncontracted</Badge>
                  <Badge tone={audit.compliance.tripwires ? 'red' : 'green'}>{audit.compliance.tripwires} tripwires</Badge>
                </div>
                {audit.findings.length > 0 && <><div className="md-h3">Findings</div><ul className="xs">{audit.findings.map((f: string, i: number) => <li key={i}>{f}</li>)}</ul></>}
                <div className="md-h3">Recommendations</div>
                <ul className="xs">{audit.recommendations.map((f: string, i: number) => <li key={i}>{f}</li>)}</ul>
              </>
            )}
          </Panel>
          {r.spec && <Panel title="Spec"><Md text={[`**${r.spec.title}**`, r.spec.problem, ...r.spec.acceptanceCriteria.map((a: any) => `- **${a.id}** Given ${a.given}, When ${a.when}, Then ${a.then}`)].join('\n')} /></Panel>}
          <button className="btn ghost" onClick={() => go(`ledger?stream=run:${r.id}`)}>View this run in the ledger →</button>
        </div>
      </div>
    </div>
  );
}
