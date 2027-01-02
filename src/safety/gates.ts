import { realpathSync } from 'node:fs';
import { basename, isAbsolute, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GateId } from '../contracts/contract.ts';
import type { Review, SecurityReport } from '../contracts/schemas.ts';
import { OUTPUT_SCHEMAS, type OutputKind } from '../contracts/schemas.ts';
import type { WorkingDiff } from '../sandbox/workspace.ts';
import type { ExecResult } from '../sandbox/exec.ts';
import type { LedgerEvent } from '../core/ledger.ts';
import { matchAny, matchAnyForbidden } from './tripwires.ts';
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

/** `grants` are paths a human allowed for this work item; they are exempt. */
export function protectedPathsGate(diff: WorkingDiff, protectedGlobs: string[], grants: string[] = []): GateResult {
  const hits = diff.files.filter((f) => matchAnyForbidden(f.path, protectedGlobs) && !matchAny(f.path, grants)).map((f) => f.path);
  return hits.length ? fail('protected-paths', `protected paths changed: ${hits.join(', ')}`, { hits }) : pass('protected-paths', 'no protected paths touched');
}

export function testsOnlyGate(diff: WorkingDiff, testGlobs: string[]): GateResult {
  if (diff.files.length === 0) return fail('tests-only', 'no tests were written');
  const nonTest = diff.files.filter((f) => !matchAny(f.path, testGlobs)).map((f) => f.path);
  return nonTest.length ? fail('tests-only', `non-test files changed: ${nonTest.join(', ')}`) : pass('tests-only', `${diff.files.length} test file(s) only`);
}

/** PR size: implementation and tests are each held to maxLines; files are counted together. */
export function prBudgetGate(diff: WorkingDiff, testGlobs: string[], maxLines: number, maxFiles: number): GateResult {
  const lines = (tests: boolean) => diff.files.filter((f) => matchAny(f.path, testGlobs) === tests).reduce((n, f) => n + f.added + f.removed, 0);
  const impl = lines(false);
  const tests = lines(true);
  const ok = impl <= maxLines && tests <= maxLines && diff.files.length <= maxFiles;
  const detail = `implementation ${impl}/${maxLines} lines, tests ${tests}/${maxLines} lines, ${diff.files.length}/${maxFiles} files`;
  const evidence = { implLines: impl, testLines: tests, files: diff.files.length };
  return ok ? pass('diff-budget', detail, evidence) : fail('diff-budget', `PR over budget: ${detail}`, evidence);
}

export function diffBudgetGate(diff: WorkingDiff, maxLines: number, maxFiles: number): GateResult {
  const ok = diff.changedLines <= maxLines && diff.files.length <= maxFiles;
  const detail = `${diff.changedLines}/${maxLines} lines, ${diff.files.length}/${maxFiles} files`;
  return ok ? pass('diff-budget', detail, { lines: diff.changedLines, files: diff.files.length }) : fail('diff-budget', `over budget: ${detail}`);
}

/** What the tests-red gate needs to tell a real red from a broken or vacuous one. */
export interface RedContext {
  /** Worktree root, to resolve absolute paths in runner output. */
  cwd: string;
  /** Test files the stage added or changed. */
  testFiles: string[];
  /** Files the agent's TestReport says hold the new tests. */
  claimedFiles: string[];
  /** Where the developer may write: a missing module there is legitimately "not implemented yet". */
  implGlobs: string[];
  testGlobs: string[];
}

export type RedCause = 'assertion' | 'missing-implementation';

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

const NO_TESTS = [/^\s*ℹ tests 0\s*$/m, /\bno tests (ran|found|collected)\b/i, /\bNo tests found\b/, /\btests? 0\b.*\bpass(ed)? 0\b/i];

/** Normalise a module path from runner output to a repo-relative path, or undefined if it isn't inside the repo. */
function repoRelative(raw: string, cwd: string): string | undefined {
  let p = raw.startsWith('file://') ? fileURLToPath(raw) : raw;
  if (isAbsolute(p)) {
    for (const root of [cwd, safeRealpath(cwd)]) {
      const r = relative(root, p);
      if (r && !r.startsWith('..') && !isAbsolute(r)) return r;
    }
    return undefined;
  }
  if (p.startsWith('./') || p.startsWith('../')) return p.replace(/^(\.\.?\/)+/, '');
  return undefined; // bare specifier: a package, not a repo file
}

function safeRealpath(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

/**
 * Classify why the new tests fail. A red only counts when it comes from the new tests asserting on
 * behaviour, or from code the developer is allowed to create not existing yet. Broken tests (syntax
 * errors, missing packages, missing fixtures) and vacuous runs (no tests discovered) don't count.
 */
/** Drop the lines that report passing tests or name subtests (node, TAP, cargo, pytest, go), keeping error text. */
function failureText(out: string): string {
  return out
    .split('\n')
    .filter((l) => !/^\s*(✔|ok \d+\b|# Subtest:|=== RUN|--- PASS:)|\.\.\. ok\s*$|\bPASSED\b/.test(l))
    .join('\n');
}

export function classifyRed(output: string, rc: RedContext): { ok: true; cause: RedCause; detail: string } | { ok: false; detail: string } {
  const out = stripAnsi(output);
  if (NO_TESTS.some((re) => re.test(out))) return { ok: false, detail: 'the runner found no tests to run' };

  // Only error text counts: a passing test may be *named* after an error (lightsOff's own suite is).
  const errors = failureText(out);
  const syntax = errors.match(/^.*\b(SyntaxError|IndentationError|TabError)\b(?: \[[A-Z_]+\])?:.*$/m);
  if (syntax && !/does not provide an export named|JSON|is not valid JSON/.test(syntax[0])) {
    return { ok: false, detail: `tests don't parse: ${syntax[0].trim().slice(0, 160)}` };
  }

  // Rust: a parse error in a test file, or a crate the repo doesn't depend on.
  const rustParse = out.match(/^error: (expected|unexpected|unterminated|mismatched closing delimiter|this file contains an unclosed delimiter).*$/m);
  if (rustParse) return { ok: false, detail: `tests don't parse: ${rustParse[0].trim().slice(0, 160)}` };
  const crate = out.match(/use of (?:undeclared crate or module|unresolved module or unlinked crate) `([^`]+)`/);
  if (crate) return { ok: false, detail: `tests use crate "${crate[1]}", which the repo doesn't depend on (no new dependencies)` };

  const pkg = out.match(/Cannot find package '([^']+)'/);
  if (pkg) return { ok: false, detail: `tests need package "${pkg[1]}", which isn't installed (no new dependencies)` };

  let cause: RedCause = 'assertion';
  const missing = [
    ...[...out.matchAll(/Cannot find module '([^']+)'/g)].map((m) => m[1]),
    ...[...out.matchAll(/url: '(file:\/\/[^']+)'/g)].map((m) => m[1]),
  ];
  for (const raw of new Set(missing)) {
    const rel = repoRelative(raw, rc.cwd);
    if (rel === undefined) {
      if (!raw.startsWith('/') && !raw.startsWith('file:')) return { ok: false, detail: `tests need module "${raw}", which isn't installed (no new dependencies)` };
      continue; // absolute path outside the repo: not ours to judge
    }
    if (matchAny(rel, rc.testGlobs)) return { ok: false, detail: `tests import ${rel}, a test file or fixture that doesn't exist (the developer can't create it)` };
    if (!matchAny(rel, rc.implGlobs) && !rc.implGlobs.some((g) => matchAny(`${rel}.js`, [g]) || matchAny(`${rel}.ts`, [g]))) {
      return { ok: false, detail: `tests import ${rel}, which is outside the developer's write scope (${rc.implGlobs.join(', ')})` };
    }
    cause = 'missing-implementation';
  }

  // Names the tests reference that the implementation doesn't provide yet (Node ESM, Python, Go, TypeScript).
  if (/does not provide an export named|ModuleNotFoundError: No module named|ImportError: cannot import name|\bundefined: \w+|has no exported member|is not a function/.test(out)) cause = 'missing-implementation';
  // Rust: unresolved names, imports, types, methods and fields are "not implemented yet".
  if (/error\[E0(425|432|412|422|423|599|609|560|061|107)\]/.test(out)) cause = 'missing-implementation';

  const mentioned = rc.testFiles.some((f) => out.includes(f) || out.includes(basename(f)));
  if (!mentioned) return { ok: false, detail: `the failure output doesn't mention any new test file (${rc.testFiles.join(', ')}), so it can't be attributed to them` };

  return { ok: true, cause, detail: cause === 'assertion' ? 'new tests fail on assertions (red)' : 'new tests fail because the implementation does not exist yet (red)' };
}

/**
 * Tests-first gate. `run` is the suite with the new tests; `control` is the same worktree with the
 * test changes reverted, which must pass, so the red is caused by the new tests and nothing else.
 */
export function testsRedGate(run: ExecResult, control: ExecResult, rc: RedContext): GateResult {
  if (run.timedOut) return fail('tests-red', `the test run timed out after ${Math.round(run.durationMs / 1000)}s: new tests must fail fast, not hang waiting for behaviour that doesn't exist yet (give each test a timeout and close what it starts)`);
  if (control.timedOut || control.code !== 0) {
    return fail('tests-red', `the suite fails even without the new tests (exit ${control.code}): existing tests or the environment are broken`, { controlExit: control.code, tail: stripAnsi(control.stdout + control.stderr).slice(-800) });
  }
  if (run.code === 0) return fail('tests-red', 'tests pass before implementation: they do not encode new behaviour');
  if (rc.testFiles.length === 0) return fail('tests-red', 'no test files were written');
  const unclaimed = rc.claimedFiles.filter((f) => !rc.testFiles.includes(f));
  if (unclaimed.length) return fail('tests-red', `report claims tests in files that were not written: ${unclaimed.join(', ')}`);
  const verdict = classifyRed(run.stdout + '\n' + run.stderr, rc);
  const tail = stripAnsi(run.stdout + run.stderr).slice(-800);
  return verdict.ok
    ? pass('tests-red', verdict.detail, { exit: run.code, cause: verdict.cause, controlExit: control.code })
    : fail('tests-red', verdict.detail, { exit: run.code, tail });
}

type MistakeOutcome = 'only-new-tests' | 'also-old-tests' | 'caught' | 'missed' | 'timed-out';
const CAUGHT: readonly MistakeOutcome[] = ['only-new-tests', 'also-old-tests', 'caught'];

/** Tests-only gate: the new tests must catch planted mistakes, at least one that today's tests miss. */
export function mistakesCaughtGate(results: { outcome: MistakeOutcome }[], refused = 0): GateResult {
  const count = (o: MistakeOutcome) => results.filter((r) => r.outcome === o).length;
  const n = results.length;
  const c = results.filter((r) => CAUGHT.includes(r.outcome)).length;
  const onlyNewTests = count('only-new-tests');
  const evidence = { planted: n, refused, onlyNewTests, alsoOldTests: count('also-old-tests'), caught: count('caught'), missed: count('missed'), timedOut: count('timed-out') };
  if (n === 0) return fail('mistakes-caught', `none of the ${refused} planned mistake(s) could be planted`, evidence);
  if (c === 0) return fail('mistakes-caught', `the new tests catch none of the ${n} planted mistake(s)`, evidence);
  if (onlyNewTests === 0) return fail('mistakes-caught', `the new tests catch ${c} of ${n} planted mistake(s), but none that today's tests miss`, evidence);
  return pass('mistakes-caught', `the new tests catch ${c} of ${n} planted mistake(s), at least one of which today's tests miss`, evidence);
}

export function testsGreenGate(run: ExecResult): GateResult {
  if (run.timedOut) return fail('tests-green', 'test run timed out');
  return run.code === 0 ? pass('tests-green', `all tests pass (${run.durationMs}ms)`) : fail('tests-green', `tests failing (exit ${run.code})`, { tail: (run.stdout + run.stderr).slice(-1500) });
}

/** Tracked files that a lint or typecheck report points at (`src/a.ts(3,4)`, `src/a.ts:3:4`, or a file header line). */
export function lintFiles(output: string, tracked: string[]): string[] {
  const text = stripAnsi(output);
  return tracked.filter((f) => new RegExp(`(^|[\\s/'"(])${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[(:\\s]|$)`, 'm').test(text));
}

/**
 * The repo's lint or typecheck command, when setup found it clean on the baseline. With `where`, a failure whose
 * errors are all in test files is marked `testFilesOnly`: the developer may not edit those, so the test engineer must.
 */
export function lintGate(run: ExecResult, command: string, where?: { tracked: string[]; testGlobs: string[] }): GateResult {
  if (run.timedOut) return fail('lint', `\`${command}\` timed out`);
  if (run.code === 0) return pass('lint', `\`${command}\` clean (${run.durationMs}ms)`);
  const output = run.stdout + run.stderr;
  const files = where ? lintFiles(output, where.tracked) : [];
  const testFilesOnly = files.length > 0 && files.every((f) => matchAny(f, where!.testGlobs));
  return fail('lint', `\`${command}\` failed (exit ${run.code})${testFilesOnly ? `: errors only in test files (${files.join(', ')})` : ''}`, { tail: stripAnsi(output).slice(-1500), files, testFilesOnly });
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

type PolicyEvent = Pick<LedgerEvent, 'seq' | 'stream' | 'type' | 'payload'>;

const POLICY_CHECKED = new Set(['contract.issued', 'identity.issued', 'policy.decided']);

const hashOf = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** The policy hash a checked event names: `payload.claims.policyHash` for identities, else `payload.policyHash`. */
function namedPolicy(e: PolicyEvent): string | undefined {
  if (e.type !== 'identity.issued') return hashOf(e.payload.policyHash);
  const claims = e.payload.claims;
  return claims && typeof claims === 'object' ? hashOf((claims as Record<string, unknown>).policyHash) : undefined;
}

/** The first checked event that does not name the policy in force (the last `policy.loaded` on `factory` before it). */
function policyMismatch(events: Iterable<PolicyEvent>): string | undefined {
  let inForce: string | undefined;
  for (const e of events) {
    if (e.type === 'policy.loaded' && e.stream === 'factory') { inForce = hashOf(e.payload.policyHash); continue; }
    if (!POLICY_CHECKED.has(e.type)) continue;
    const named = namedPolicy(e);
    // Older ledgers: contracts and identities without a hash pass while no policy has been loaded.
    // A policy decision must always name the policy it was made under.
    const ok = named === undefined ? inForce === undefined && e.type !== 'policy.decided' : named === inForce;
    if (!ok) return `policy mismatch at seq ${e.seq} (${e.type}): names ${named ?? 'none'}, in force ${inForce ?? 'none'}`;
  }
  return undefined;
}

export function chainGate(v: { ok: boolean; count: number; reason?: string; brokenAt?: number }, events?: Iterable<PolicyEvent>): GateResult {
  if (!v.ok) return fail('chain-verified', `ledger chain broken at ${v.brokenAt}: ${v.reason}`);
  const mismatch = events ? policyMismatch(events) : undefined;
  return mismatch ? fail('chain-verified', mismatch) : pass('chain-verified', `ledger chain intact (${v.count} events)`);
}
