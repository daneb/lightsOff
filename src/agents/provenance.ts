// Stage provenance footer for a slice's pull request: which stages built it,
// under which principal and contract, and where in the ledger.
import type { LedgerEvent } from '../core/ledger.ts';
import { codeCell, oneLine } from './markdown.ts';

const FALLBACK = 'This slice was built in an earlier run. Its commits name the stages that made it.';
const NONE = '–';

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const blank = (value: string) => value.trim() === '';

/** The role as plain text in a cell: pipes and backticks escaped, line breaks as a space. */
const roleCell = (role: string) => (blank(role) ? NONE : oneLine(role).replace(/[|`]/g, '\\$&'));
const idCell = (id: string) => (blank(id) ? NONE : codeCell(id));
const contractCell = (ids: string[]) => ids.filter((id) => !blank(id)).map(codeCell).join(', ') || NONE;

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
      if (payload.sliceId === sliceId) stages.set(stageId, { role: text(payload.role), principal: '', contracts: [], startSeq: seq, endSeq: null });
      continue;
    }
    const stage = stages.get(stageId);
    if (!stage) continue;
    if (type === 'stage.completed') stage.endSeq = seq;
    else if (type === 'identity.issued') stage.principal = text(payload.principal);
    else if (type === 'contract.issued') {
      const id = text((payload.contract as { contractId?: unknown } | undefined)?.contractId);
      if (!stage.contracts.includes(id)) stage.contracts.push(id);
    }
  }
  const rows = [...stages.values()]
    .filter((s) => s.endSeq !== null)
    .sort((a, b) => a.startSeq - b.startSeq)
    .map((s) => `| ${roleCell(s.role)} | ${idCell(s.principal)} | ${contractCell(s.contracts)} | ${s.startSeq}–${s.endSeq} |`);
  if (rows.length === 0) return FALLBACK;
  return ['| Stage | Principal | Contract | Ledger |', '|---|---|---|---|', ...rows].join('\n');
}
