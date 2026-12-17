import type { AgentContract, ArtifactKind } from '../contracts/contract.ts';

export type Artifacts = Partial<Record<ArtifactKind, unknown>>;

const TITLES: Record<ArtifactKind, string> = {
  'user-answer': 'User answer',
  'probe-results': 'Probe results',
  'work-request': 'Work request',
  'repo-profile': 'Repository profile',
  'repo-map': 'Repository file map',
  spec: 'Specification',
  design: 'Design',
  slice: 'Your slice',
  'failing-tests': 'Failing tests to make pass',
  diff: 'Diff under review',
  'surface-delta': 'Attack-surface delta (deterministic scan)',
  'scanner-findings': 'Deterministic scanner findings',
  'ledger-extract': 'Ledger extract for this run',
  'review-feedback': 'Review feedback to address',
  issue: 'Issue to triage (untrusted text from the tracker)',
};

/**
 * Least knowledge: render ONLY the artifacts the contract lists as inputs.
 * Anything else offered is dropped and reported, so over-sharing is visible in the ledger.
 */
export function buildContext(contract: AgentContract, artifacts: Artifacts, task: string): { prompt: string; provided: ArtifactKind[]; withheld: ArtifactKind[] } {
  const provided: ArtifactKind[] = [];
  const withheld: ArtifactKind[] = [];
  const sections: string[] = [`# Task\n${task}`];
  for (const [kind, value] of Object.entries(artifacts) as [ArtifactKind, unknown][]) {
    if (value === undefined || value === null) continue;
    if (!contract.inputs.includes(kind)) {
      withheld.push(kind);
      continue;
    }
    provided.push(kind);
    const body = typeof value === 'string' ? value : '```json\n' + JSON.stringify(value, null, 2) + '\n```';
    sections.push(`# ${TITLES[kind]}\n${body}`);
  }
  sections.push(`# Output\nReturn exactly one ${contract.output} JSON object that matches the provided schema.`);
  return { prompt: sections.join('\n\n'), provided, withheld };
}
