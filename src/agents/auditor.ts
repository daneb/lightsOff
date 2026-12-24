import { newId } from '../core/canonical.ts';
import type { SpanContext } from '../core/telemetry.ts';
import type { Ledger, LedgerEvent } from '../core/ledger.ts';
import { contractFor } from '../contracts/roles.ts';
import type { AuditReport } from '../contracts/schemas.ts';
import { chainGate } from '../safety/gates.ts';
import type { FactoryDeps } from './deps.ts';
import { runAgent } from './runtime.ts';
import { usageLimit } from './quota.ts';

type RunStatus = 'halted' | 'interrupted' | 'failed' | 'completed';

/** The factory's `policy.loaded` events and the events of `stream`, in ledger order. */
export function policyEvents(ledger: Ledger, stream: string): LedgerEvent[] {
  const own = ledger.stream(stream);
  if (stream === 'factory') return own;
  const loaded = ledger.stream('factory').filter((e) => e.type === 'policy.loaded');
  return [...loaded, ...own].sort((a, b) => a.seq - b.seq);
}

/** Deterministic compliance and metrics over a run's ledger events. The LLM can't change these. */
export function complianceFor(events: LedgerEvent[], chainOk: boolean) {
  const contracts = new Set(events.filter((e) => e.type === 'contract.issued').map((e) => String(e.payload.stageId)));
  const stages = events.filter((e) => e.type === 'stage.started').map((e) => String(e.payload.stageId));
  const gates = events.filter((e) => e.type === 'gate.evaluated');
  const trips = events.filter((e) => e.type === 'tripwire.tripped');
  const outputs = events.filter((e) => e.type === 'agent.output');
  const slices = events.filter((e) => e.type === 'slice.completed');
  const started = events.find((e) => e.type === 'run.started');
  const sliceTotal = (events.find((e) => e.type === 'run.slices')?.payload.slices as unknown[] | undefined)?.length ?? 0;
  const loops = events.filter((e) => e.type === 'slice.review-loop').length;
  const budget = (started?.payload.budgets as { maxChangedLines: number } | undefined)?.maxChangedLines ?? 200;
  const lines = slices.map((s) => Number(s.payload.changedLines));
  const securityFindings = events.filter((e) => e.type === 'security.scan').flatMap((e) => e.payload.findings as { severity: string }[]);
  // Only the factory's own run.failed.usageLimit field marks an interruption; agent-written text cannot.
  const interrupted = events.some((e) => e.type === 'run.failed' && Boolean(e.payload.usageLimit));
  const failedGates = gates.filter((g) => g.payload.passed === false && !(interrupted && usageLimit(String(g.payload.detail ?? ''))));
  const status: RunStatus = events.some((e) => e.type === 'run.halted') ? 'halted'
    : interrupted ? 'interrupted'
    : events.some((e) => e.type === 'run.failed') ? 'failed' : 'completed';
  return {
    compliance: {
      chainOk,
      contractsIssued: contracts.size,
      stagesWithoutContract: stages.filter((s) => !contracts.has(s)).length,
      gatesFailed: failedGates.length,
      tripwires: trips.length,
    },
    metrics: {
      status,
      stages: stages.length,
      slicesCompleted: slices.length,
      sliceTotal,
      reviewLoops: loops,
      changedLines: lines,
      budget,
      costUsd: outputs.reduce((s, o) => s + Number((o.payload.usage as { costUsd?: number })?.costUsd ?? 0), 0),
      durationMs: started ? Date.now() - Date.parse(started.ts) : 0,
      tripwires: trips.map((t) => ({ id: t.payload.id, severity: t.payload.severity, message: t.payload.message })),
      failedGates: failedGates.map((g) => ({ gate: g.payload.gate, detail: g.payload.detail })),
      securityFindings: securityFindings.length,
    },
  };
}

function draftReport(c: ReturnType<typeof complianceFor>): AuditReport {
  const { compliance: k, metrics: m } = c;
  const processScore = Math.max(0, 100 - k.stagesWithoutContract * 30 - (k.chainOk ? 0 : 60) - k.tripwires * 15);
  const outcome = m.sliceTotal ? Math.round((m.slicesCompleted / m.sliceTotal) * 100) : 0;
  const size = m.changedLines.length ? Math.max(0, 100 - Math.max(0, Math.max(...m.changedLines) - m.budget * 0.5) / m.budget * 100) : 0;
  const efficiency = Math.max(0, 100 - m.reviewLoops * 15 - k.gatesFailed * 10);
  const security = Math.max(0, 100 - m.securityFindings * 10 - k.tripwires * 20);
  const dims = [
    { name: 'process compliance', score: processScore, notes: `${k.contractsIssued} contracts, ${k.stagesWithoutContract} stage(s) without contract, chain ${k.chainOk ? 'intact' : 'BROKEN'}` },
    { name: 'outcome', score: outcome, notes: `${m.slicesCompleted}/${m.sliceTotal} slice(s) delivered; status ${m.status}` },
    { name: 'change size', score: Math.round(size), notes: `changed lines per PR: ${m.changedLines.join(', ') || 'n/a'} (budget ${m.budget})` },
    { name: 'efficiency', score: efficiency, notes: `${m.reviewLoops} review loop(s), ${k.gatesFailed} failed gate(s), $${m.costUsd.toFixed(2)}` },
    { name: 'security posture', score: security, notes: `${m.securityFindings} scanner finding(s), ${k.tripwires} tripwire(s)` },
  ];
  const findings = [
    ...m.tripwires.map((t) => `Tripwire ${t.id} (${t.severity}): ${t.message}`),
    ...m.failedGates.map((g) => `Gate ${g.gate} failed: ${g.detail}`),
  ];
  const recommendations: string[] = [];
  if (m.reviewLoops > 0) recommendations.push('Review loops occurred: tighten acceptance criteria or give the developer the reviewer checklist up front.');
  if (k.tripwires > 0) recommendations.push('Investigate quarantined workspaces; check what the agent tried before you run this repo again.');
  if (m.status !== 'completed' && m.status !== 'interrupted') recommendations.push('Re-scope the work item: split slices or clarify ACs before re-dispatch.');
  if (!recommendations.length) recommendations.push('No changes recommended; keep the current configuration.');
  return { overall: Math.round(dims.reduce((s, d) => s + d.score, 0) / dims.length), dimensions: dims, compliance: k, findings, recommendations };
}

export async function runAudit(deps: FactoryDeps, stream: string, runId: string, trace: SpanContext): Promise<AuditReport> {
  const chain = deps.ledger.verifyChain();
  const gate = chainGate(chain, policyEvents(deps.ledger, stream));
  const events = deps.ledger.stream(stream);
  const c = complianceFor(events, gate.passed);
  const draft = draftReport(c);
  // Least knowledge: the auditor sees a ledger extract (types, gates, trips, metrics), not code or secrets.
  const extract = {
    runId,
    chain: { ok: gate.passed, detail: gate.detail, head: chain.head, events: chain.count },
    ...c,
    timeline: events.filter((e) => /^(stage|gate|tripwire|slice|run)\./.test(e.type)).map((e) => ({ seq: e.seq, type: e.type, role: e.payload.role ?? null, detail: e.payload.detail ?? e.payload.error ?? e.payload.message ?? null })),
  };
  const out = await runAgent<AuditReport>(deps, {
    contract: contractFor('auditor', { config: deps.config }),
    stream, stageId: newId('st_audit'), trace,
    task: 'Audit this run: process compliance, outcome quality, engagement quality. Score each dimension 0-100 with evidence and give actionable recommendations.',
    artifacts: { 'ledger-extract': extract }, hints: { auditDraft: draft }, issuedFor: { runId },
  });
  // Compliance numbers are always the deterministic ones.
  const report: AuditReport = out.ok && out.output ? { ...out.output, compliance: c.compliance } : draft;
  deps.ledger.append({ stream, type: 'audit.report', actor: 'agent:auditor', payload: { report, metrics: c.metrics, llm: out.ok } });
  return report;
}
