// Stage provenance footer for a slice's pull request: which stages built it,
// under which principal and contract, and where in the ledger.
import type { LedgerEvent } from '../core/ledger.ts';

const FALLBACK = 'This slice was built in an earlier run. Its commits name the stages that made it.';

interface StageRow {
  role: string;
  principal: string;
  contracts: string[];
  startSeq: number;
  endSeq: number | null;
}

export function stageFooter(events: Iterable<Pick<LedgerEvent, 'seq' | 'type' | 'payload'>>, sliceId: string): string {
  const stages = new Map<string, StageRow>();
  for (const { seq, type, payload } of events) {
    const stageId = payload.stageId;
    if (typeof stageId !== 'string') continue;
    if (type === 'stage.started') {
      if (payload.sliceId === sliceId) stages.set(stageId, { role: String(payload.role), principal: '', contracts: [], startSeq: seq, endSeq: null });
      continue;
    }
    const stage = stages.get(stageId);
    if (!stage) continue;
    if (type === 'stage.completed') stage.endSeq = seq;
    else if (type === 'identity.issued') stage.principal = String(payload.principal);
    else if (type === 'contract.issued') {
      const id = String((payload.contract as { contractId?: unknown } | undefined)?.contractId);
      if (!stage.contracts.includes(id)) stage.contracts.push(id);
    }
  }
  const rows = [...stages.values()]
    .filter((s) => s.endSeq !== null)
    .sort((a, b) => a.startSeq - b.startSeq)
    .map((s) => `| ${s.role} | \`${s.principal}\` | ${s.contracts.map((c) => `\`${c}\``).join(', ')} | ${s.startSeq}–${s.endSeq} |`);
  if (rows.length === 0) return FALLBACK;
  return ['| Stage | Principal | Contract | Ledger |', '|---|---|---|---|', ...rows].join('\n');
}
