import type { SecurityFinding } from '../contracts/schemas.ts';

/**
 * Downgrades each `high` finding whose message a person accepted to a `medium` copy that says so. Every other
 * finding, and the order, stays the same. The input is not modified.
 */
export function markAccepted(findings: SecurityFinding[], accepted: string[]): SecurityFinding[] {
  return findings.map((f) => f.severity === 'high' && accepted.includes(f.message)
    ? { ...f, severity: 'medium', message: `${f.message} (accepted by a person)` }
    : f);
}
