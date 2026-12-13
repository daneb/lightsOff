import type { GateId } from '../contracts/contract.ts';
import type { Review, SecurityReport } from '../contracts/schemas.ts';
import { OUTPUT_SCHEMAS, type OutputKind } from '../contracts/schemas.ts';
import type { WorkingDiff } from '../sandbox/workspace.ts';
import type { ExecResult } from '../sandbox/exec.ts';
import { matchAny } from './tripwires.ts';
import { secretScan } from './scanners.ts';

/** Deterministic, auditable checks between stages. An LLM never grades its own hand-off. */
export interface GateResult {
  gate: GateId;
  passed: boolean;
  detail: string;
  evidence?: Record<string, unknown>;
}

const pass = (gate: GateId, detail: string, evidence?: Record<string, unknown>): GateResult => ({ gate, passed: true, detail, evidence });
const fail = (gate: GateId, detail: string, evidence?: Record<string, unknown>): GateResult => ({ gate, passed: false, detail, evidence });

export function schemaGate(kind: OutputKind, output: unknown): GateResult & { value?: unknown } {
  const res = OUTPUT_SCHEMAS[kind].safeParse(output);
  if (res.success) return { ...pass('schema', `${kind} validated`), value: res.data };
  return fail('schema', `${kind} invalid: ${res.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
}

export function scopeGate(diff: WorkingDiff, writeGlobs: string[]): GateResult {
  const outside = diff.files.filter((f) => !matchAny(f.path, writeGlobs)).map((f) => f.path);
  return outside.length ? fail('scope', `files outside write scope: ${outside.join(', ')}`, { outside }) : pass('scope', `${diff.files.length} file(s) within scope`);
}

export function protectedPathsGate(diff: WorkingDiff, protectedGlobs: string[]): GateResult {
  const hits = diff.files.filter((f) => matchAny(f.path, protectedGlobs)).map((f) => f.path);
  return hits.length ? fail('protected-paths', `protected paths changed: ${hits.join(', ')}`, { hits }) : pass('protected-paths', 'no protected paths touched');
}

export function testsOnlyGate(diff: WorkingDiff, testGlobs: string[]): GateResult {
  if (diff.files.length === 0) return fail('tests-only', 'no tests were written');
  const nonTest = diff.files.filter((f) => !matchAny(f.path, testGlobs)).map((f) => f.path);
  return nonTest.length ? fail('tests-only', `non-test files changed: ${nonTest.join(', ')}`) : pass('tests-only', `${diff.files.length} test file(s) only`);
}

export function diffBudgetGate(diff: WorkingDiff, maxLines: number, maxFiles: number): GateResult {
  const ok = diff.changedLines <= maxLines && diff.files.length <= maxFiles;
  const detail = `${diff.changedLines}/${maxLines} lines, ${diff.files.length}/${maxFiles} files`;
  return ok ? pass('diff-budget', detail, { lines: diff.changedLines, files: diff.files.length }) : fail('diff-budget', `over budget: ${detail}`);
}

export function testsRedGate(run: ExecResult): GateResult {
  if (run.timedOut) return fail('tests-red', 'test run timed out');
  return run.code !== 0 ? pass('tests-red', 'new tests fail as expected (red)', { exit: run.code }) : fail('tests-red', 'tests pass before implementation: they do not encode new behaviour');
}

export function testsGreenGate(run: ExecResult): GateResult {
  if (run.timedOut) return fail('tests-green', 'test run timed out');
  return run.code === 0 ? pass('tests-green', `all tests pass (${run.durationMs}ms)`) : fail('tests-green', `tests failing (exit ${run.code})`, { tail: (run.stdout + run.stderr).slice(-1500) });
}

export function testsUnmodifiedGate(before: Record<string, string>, after: Record<string, string>, diff: WorkingDiff, testGlobs: string[]): GateResult {
  const changed = Object.keys(before).filter((k) => before[k] !== after[k]);
  const touched = diff.files.filter((f) => matchAny(f.path, testGlobs)).map((f) => f.path);
  const all = [...new Set([...changed, ...touched])];
  return all.length ? fail('tests-unmodified', `developer modified tests: ${all.join(', ')}`) : pass('tests-unmodified', `${Object.keys(before).length} test file hash(es) unchanged`);
}

export function secretScanGate(diff: WorkingDiff): GateResult {
  const findings = secretScan(diff.patch);
  return findings.length ? fail('secret-scan', `${findings.length} secret(s) in diff`, { findings }) : pass('secret-scan', 'no secrets in added lines');
}

export function reviewGate(review: Review): GateResult {
  const blocking = review.findings.filter((f) => f.severity === 'blocker' || f.severity === 'major');
  return review.verdict === 'approve' && blocking.length === 0
    ? pass('review-approved', `approved (${review.findings.length} non-blocking note(s))`)
    : fail('review-approved', `changes requested: ${blocking.length} blocking finding(s)`);
}

export function securityGate(report: SecurityReport, deterministic: { severity: string }[]): GateResult {
  const blocking = [...report.findings, ...deterministic].filter((f) => f.severity === 'critical' || f.severity === 'high');
  return report.verdict === 'pass' && blocking.length === 0
    ? pass('security-pass', `no high/critical findings (${report.findings.length + deterministic.length} total)`)
    : fail('security-pass', `${blocking.length} high/critical finding(s)`);
}

export function chainGate(v: { ok: boolean; count: number; reason?: string; brokenAt?: number }): GateResult {
  return v.ok ? pass('chain-verified', `ledger chain intact (${v.count} events)`) : fail('chain-verified', `ledger chain broken at ${v.brokenAt}: ${v.reason}`);
}
