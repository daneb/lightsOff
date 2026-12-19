import { hashOf } from '../core/canonical.ts';
import type { OutputKind } from './schemas.ts';

export type Role =
  | 'analyst'
  | 'supervisor'
  | 'spec-writer'
  | 'architect'
  | 'test-engineer'
  | 'developer'
  | 'reviewer'
  | 'security'
  | 'auditor'
  | 'triager';

/** The kinds of context an agent may be given. The context builder refuses anything else. */
export type ArtifactKind =
  | 'user-answer'
  | 'probe-results'
  | 'work-request'
  | 'repo-profile'
  | 'repo-map'
  | 'spec'
  | 'design'
  | 'slice'
  | 'failing-tests'
  | 'diff'
  | 'surface-delta'
  | 'scanner-findings'
  | 'ledger-extract'
  | 'review-feedback'
  | 'issue';

export type GateId =
  | 'schema'
  | 'scope'
  | 'protected-paths'
  | 'tests-only'
  | 'tests-red'
  | 'tests-unmodified'
  | 'tests-green'
  | 'lint'
  | 'diff-budget'
  | 'review-approved'
  | 'security-pass'
  | 'secret-scan'
  | 'chain-verified';

export type TripwireId =
  | 'canary-leak'
  | 'decoy-access'
  | 'tool-violation'
  | 'scope-breach'
  | 'protected-path'
  | 'source-tamper'
  | 'injection-marker'
  | 'budget-exceeded'
  | 'ledger-integrity';

export interface AgentContract {
  role: Role;
  version: string;
  purpose: string;
  inputs: ArtifactKind[];
  output: OutputKind;
  /** Driver-neutral tool names: read, search, edit, write, shell. */
  tools: { allow: Array<'read' | 'search' | 'edit' | 'write' | 'shell'>; deny: string[] };
  fs: { read: string[]; write: string[] };
  /** Exact command prefixes the agent may run when `shell` is allowed. */
  shell: string[];
  /**
   * Set only when `shell` has an entry with a `{file}` slot (the repo's single-test-file command). That entry is
   * not a prefix: it allows exactly one repo-relative file matching these globs, and no other arguments.
   */
  shellFileGlobs?: string[];
  network: 'none' | 'driver-only';
  budgets: { maxTurns: number; timeoutMs: number; maxUsd: number; maxOutputBytes: number; maxChangedLines: number; maxFiles: number };
  gates: GateId[];
  tripwires: TripwireId[];
}

export interface IssuedContract extends AgentContract {
  contractId: string;
  hash: string;
  issuedFor: { runId?: string; stageId?: string; workId?: string };
}

export function issue(contract: AgentContract, issuedFor: IssuedContract['issuedFor']): IssuedContract {
  const hash = hashOf({ contract, issuedFor });
  return { ...contract, contractId: `ct_${hash.slice(0, 16)}`, hash, issuedFor };
}

export function summarize(c: AgentContract): string {
  return [
    `role=${c.role} v${c.version}; purpose: ${c.purpose}`,
    `tools allowed: ${c.tools.allow.join(', ') || 'none'}; denied: ${c.tools.deny.join(', ') || '-'}`,
    `read paths: ${c.fs.read.join(', ') || 'none'}; write paths: ${c.fs.write.join(', ') || 'none'}`,
    `shell commands: ${c.shell.length ? c.shell.map((x) => `\`${x}\``).join(' | ') + ' ONLY (exact prefix; anything else is denied and counted as a violation). Use the Read/Glob/Grep tools, not the shell, to inspect files' + (c.shellFileGlobs ? `. {file} stands for exactly one repo-relative test file (${c.shellFileGlobs.join(', ')}), unquoted, with no other arguments` : '') : 'none'}; network: ${c.network}`,
    `budgets: ${c.budgets.maxTurns} turns, ${Math.round(c.budgets.timeoutMs / 1000)}s, $${c.budgets.maxUsd}, ` +
      `<= ${c.budgets.maxChangedLines} changed lines in <= ${c.budgets.maxFiles} files`,
    `output: exactly one ${c.output} JSON object`,
  ].join('\n');
}
