import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { newId } from '../core/canonical.ts';
import { criticalPathsFor, trackAtLeast, type Track } from '../core/config.ts';
import { newSpanId, newTraceId } from '../core/telemetry.ts';
import { contractFor } from '../contracts/roles.ts';
import type { ComplexityAssessment, EnvironmentManifest, RepoSpec, ScopeAssessment, Spec } from '../contracts/schemas.ts';
import type { IssueLink } from '../safety/merge-policy.ts';
import { redactSecrets } from '../safety/scanners.ts';
import { matchAny, matchAnyForbidden } from '../safety/tripwires.ts';
import { treeFiles } from '../sandbox/workspace.ts';
import type { FactoryDeps } from './deps.ts';
import { runAgent } from './runtime.ts';
import { shadowStart } from './shadow.ts';

/** Deterministic Definition-of-Ready rubric. The LLM can add questions but never lower the bar. */
const VAGUE = ['fast', 'faster', 'quick', 'robust', 'user-friendly', 'intuitive', 'etc', 'somehow', 'maybe', 'simple', 'better', 'improve', 'nice', 'modern', 'scalable', 'seamless', 'asap'];

export function specToMarkdown(spec: Spec): string {
  return [
    `# ${spec.title}`,
    `## Problem\n${spec.problem}`,
    `## Goals\n${spec.goals.map((g) => `- ${g}`).join('\n')}`,
    nonGoalsSection(spec),
    `## Acceptance criteria\n${spec.acceptanceCriteria.map(criterionLine).join('\n')}`,
    `## Constraints\n${spec.constraints.map((g) => `- ${g}`).join('\n') || '- (none)'}`,
  ].join('\n\n');
}

function nonGoalsSection(spec: Spec): string {
  return `## Non-goals\n${spec.nonGoals.map((g) => `- ${g}`).join('\n') || '- (none)'}`;
}

function criterionLine(a: Spec['acceptanceCriteria'][number]): string {
  return `- **${a.id}** ${a.scenario}: Given ${a.given}, When ${a.when}, Then ${a.then}`;
}

export function scopeRubric(request: string, repo: RepoSpec | undefined, spec?: Spec): ScopeAssessment {
  const text = spec ? specToMarkdown(spec) : request;
  const lower = text.toLowerCase();
  const missing: string[] = [];
  const questions: string[] = [];
  let score = 0;

  if (repo) score += 20;
  else { missing.push('target repository'); questions.push('Which verified repository should this change go into?'); }

  const firstPara = text.split(/\n\s*\n/)[0] ?? '';
  if (firstPara.replace(/^#.*$/m, '').trim().length >= 30 || spec?.problem) score += 20;
  else { missing.push('problem statement'); questions.push('What problem does this solve, and for whom? One or two sentences.'); }

  const acCount = spec?.acceptanceCriteria.length ?? text.split('\n').filter((l) => /\b(given|when|then|should|must)\b/i.test(l) && /^\s*([-*]|\d+\.|given|when|then|scenario)/i.test(l)).length;
  if (acCount >= 1) score += 30;
  else { missing.push('testable acceptance criteria'); questions.push('What observable behaviour proves this is done? List acceptance criteria as "Given … When … Then …" bullets.'); }

  if (spec?.nonGoals.length || /non-goals?|out of scope|not in scope|won't|will not/.test(lower)) score += 10;
  else { missing.push('non-goals'); questions.push('What is explicitly out of scope for this change?'); }

  if (spec?.constraints.length || /constraint|must not|without|no new dependenc|backward[- ]compat/.test(lower)) score += 10;
  else missing.push('constraints (optional)');

  const vagueTerms = VAGUE.filter((v) => new RegExp(`\\b${v}\\b`, 'i').test(text));
  score -= Math.min(20, vagueTerms.length * 5);
  if (vagueTerms.length) questions.push(`Please make these measurable: ${vagueTerms.map((v) => `"${v}"`).join(', ')}.`);

  if (/\b(rewrite|re-architect|migrate everything|whole (app|system)|all services)\b/.test(lower)) {
    score -= 10;
    questions.push('This sounds larger than one change. Can we split it into independently shippable pieces?');
  }

  score = Math.max(0, Math.min(100, score + 10));
  const ready = !!repo && acCount >= 1 && score >= 70;
  return { ready, score, missing, vagueTerms, questions: questions.slice(0, 5) };
}

const RISK_DOMAINS: Array<[string, RegExp, number]> = [
  ['authentication / session', /\b(auth|login|logout|password|session|token|oauth|sso|jwt)\b/i, 2],
  ['cryptography', /\b(crypt(?:o(?:graph\w*)?)?|(?:en|de)crypt\w*|sign(?:ing|atures?)|hash(?:ing|es|ed)?|tls|certificates?)\b/i, 2],
  ['payments / billing', /\b(payment|billing|invoice|charge|refund|stripe)\b/i, 2],
  ['data migration / schema', /\b(migration|schema|database|ddl|backfill)\b/i, 2],
  ['concurrency', /\b(concurren|race condition|thread|lock|queue|async worker)\b/i, 1],
  ['public API / breaking change', /\b(public api|breaking|endpoint|deprecat|versioning|routes?)\b/i, 1],
  ['recovery / restart', /\b(restart|resume|recover|crash|abandon)\b/i, 1],
  ['new dependency', /\b(new dependenc\w*|add (?:a |an |the )?(?:new )?(?:[\w@./-]+ )?(?:library|package|dependency)|install (?:a |the )?(?:[\w@./-]+ )?(?:library|package)|(?:npm|pnpm|yarn|bun) (?:install|i|add) (?!-)[\w@][\w@./-]*)\b/i, 1],
  ['permissions / access control', /\b(permissions?(?!\s+denied)|rbac|role-based|access control|admin)\b/i, 2],
];

/**
 * Blank out quoted material (closed fenced blocks, inline backtick spans, same-line double-quoted spans)
 * so risk keywords that are only quoted, e.g. pasted logs or commands, don't count. Unclosed delimiters are left alone.
 */
export function stripQuotedMaterial(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/"[^"\n]*"/g, ' ');
}

const CLOSED_FENCE = /```[\s\S]*?```/g;
const CLAUSE_BOUNDARY = /(;|\n|\.(?=\s|$))/;
const NEGATED_CLAUSE = /^\s*(?:(?:[-*+]|\d+[.)])\s*)?(?:[A-Za-z0-9-]+(?:\s+[A-Za-z0-9-]+)?\s*:\s*)?(?:no|not|don['’]t|do not|never|without|avoid|leave)\b/i;
const STAYS_AS_IS = /\b(?:unchanged|untouched|no changes|not modified|as they are|keep working|still pass\w*)\b/i;

function blankNegatedProse(prose: string): string {
  return prose
    .split(CLAUSE_BOUNDARY)
    .map((part) => (NEGATED_CLAUSE.test(part) || STAYS_AS_IS.test(part) ? ' '.repeat(part.length) : part))
    .join('');
}

/**
 * Blank (same length) the rendered line of each acceptance criterion with a stays-as-is phrase in any field,
 * so the criterion is judged whole even when its fields contain clause separators.
 */
export function blankStaysAsIsCriteria(text: string, spec?: Spec): string {
  if (!spec) return text;
  let out = text;
  for (const a of spec.acceptanceCriteria) {
    if (![a.scenario, a.given, a.when, a.then].some((f) => STAYS_AS_IS.test(f))) continue;
    const line = criterionLine(a);
    out = out.split(line).join(' '.repeat(line.length));
  }
  return out;
}

function blankAll(text: string, needle: string): string {
  return text.split(needle).join(' '.repeat(needle.length));
}

/**
 * Blank (same length) the rendered Non-goals section of the spec, so out-of-scope work adds no risk or touched files.
 * Falls back to blanking each rendered non-goal line when the section isn't found verbatim. Without a spec, returns the text as is.
 */
export function blankNonGoals(text: string, spec?: Spec): string {
  if (!spec) return text;
  const section = nonGoalsSection(spec);
  if (text.includes(section)) return blankAll(text, section);
  return spec.nonGoals.reduce((out, g) => blankWholeLines(out, `- ${g}`), text);
}

/** Blank (same length) each occurrence of `line` that starts at the text start or after a line feed and ends at the text end or before one. */
function blankWholeLines(text: string, line: string): string {
  const literal = line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(`(?<=^|\\n)${literal}(?=\\n|$)`, 'g'), ' '.repeat(line.length));
}

const PARAM_SENSE = /\b(?:functions?|methods?|arguments?|parameters?|keywords?|modules?|upstream(?:['’]s)?)\b/i;
const CRYPTO_SENSE =
  /\b(?:webhooks?|tokens?|keys?|certificates?|requests?|payloads?|signed|signing|cryptograph\w*|signatures? (?:verification|validation|checks?)|verif(?:y|ies|ying) (?:the )?module signatures?)\b/i;

/** Blank (same length) "signature" in clauses about function parameters (e.g. "upstream's signature"), unless the clause is crypto-sense. */
export function blankParameterSignatures(text: string): string {
  return text
    .split(CLAUSE_BOUNDARY)
    .map((part) => (PARAM_SENSE.test(part) && !CRYPTO_SENSE.test(part) ? part.replace(/\bsignatures?\b/gi, (s) => ' '.repeat(s.length)) : part))
    .join('');
}

/** Blank (same length) lockfile names and "lock file(s)" / "lockfile" so they don't read as concurrency. */
export function blankLockfileMentions(text: string): string {
  return text.replace(/\b(?:Cargo|uv|poetry|yarn)\.lock\b|\block[ -]?files?\b/gi, (s) => ' '.repeat(s.length));
}

/**
 * Blank out prose clauses that start with a negation word, optionally after a short label
 * (e.g. "No new dependencies.", "Constraint: don't change Cargo.toml"), and clauses that say things stay as they are
 * ("Keep Cargo.lock unchanged."), so they don't count as work. Closed fenced blocks are kept as they are.
 */
export function stripNegatedClauses(text: string): string {
  let out = '';
  let last = 0;
  for (const m of text.matchAll(CLOSED_FENCE)) {
    out += blankNegatedProse(text.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + blankNegatedProse(text.slice(last));
}

/** The text's length without closed fenced code blocks; an unclosed fence counts as prose. */
export function proseLength(text: string): number {
  return text.replace(CLOSED_FENCE, '').length;
}

/** What the supervisor knows about the target repo when it sizes a change. */
export interface RepoFacts {
  /** Tracked files at the base ref (empty if the mirror isn't available). */
  files: string[];
  /** Per-PR file budget; estimates above it push the track up. */
  maxFiles?: number;
  /** Globs for files whose changes always need a human to approve the plan. */
  criticalPaths?: string[];
}

const CRITICAL_PATHS = 'critical paths';

const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|swift|c|h|cpp|hpp|scala|sql|json|ya?ml|toml|md|sh|css|scss|html|vue|svelte)$/i;

/** Product names that look like file names in prose. */
const PROSE_NAMES = /^(node|vue|next|nuxt|express|react|angular|deno|three|chart|d3|ember|backbone|socket\.io)\.js$/i;

/** Paths and file names the request mentions, e.g. `src/auth/session.ts` or `slugify.js`. */
export function referencedPaths(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?<![\w/.-])(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{1,6}(?![\w/])/g)) {
    const ref = m[0].replace(/^\.\//, '');
    if (ref.includes('/') || (CODE_EXT.test(ref) && !PROSE_NAMES.test(ref))) out.add(ref);
  }
  return [...out];
}

/**
 * Estimate which files a change touches: mentioned files that exist, plus mentioned paths that would be new.
 * Files named only in negated clauses ("Don't change Cargo.toml") are not counted.
 */
export function estimateTouchedFiles(text: string, files: string[]): { existing: string[]; added: string[] } {
  const existing = new Set<string>();
  const added: string[] = [];
  for (const ref of referencedPaths(stripNegatedClauses(text))) {
    const hits = files.filter((f) => f === ref || f.endsWith(`/${ref}`));
    if (hits.length) hits.slice(0, 3).forEach((h) => existing.add(h));
    else if (ref.includes('/')) added.push(ref);
  }
  return { existing: [...existing], added };
}

export function complexityScore(text: string, spec: Spec | undefined, repo: RepoFacts): ComplexityAssessment {
  const factors: ComplexityAssessment['factors'] = [];
  const acs = spec?.acceptanceCriteria.length ?? text.split('\n').filter((l) => /\b(given|then|should|must)\b/i.test(l)).length;
  if (acs > 6) factors.push({ name: 'many acceptance criteria', weight: 2, evidence: `${acs} ACs` });
  else if (acs > 3) factors.push({ name: 'several acceptance criteria', weight: 1, evidence: `${acs} ACs` });
  const scored = blankNonGoals(blankStaysAsIsCriteria(text, spec), spec);
  const riskText = blankLockfileMentions(blankParameterSignatures(stripQuotedMaterial(stripNegatedClauses(scored))));
  for (const [name, re, weight] of RISK_DOMAINS) {
    const m = re.exec(riskText);
    if (m) factors.push({ name, weight, evidence: `mentions "${m[0]}"` });
  }

  const touched = estimateTouchedFiles(scored, repo.files);
  const estimate = touched.existing.length + touched.added.length;
  const budget = repo.maxFiles ?? Infinity;
  const touchedEvidence = `~${estimate} file(s): ${[...touched.existing, ...touched.added.map((a) => `${a} (new)`)].slice(0, 6).join(', ')}${estimate > 6 ? ', …' : ''}`;
  if (estimate > budget) factors.push({ name: 'exceeds file budget', weight: 2, evidence: `${touchedEvidence}; budget ${budget}` });
  else if (estimate > Math.max(3, budget / 2)) factors.push({ name: 'touches many files', weight: 1, evidence: touchedEvidence });

  const modules = new Set([...touched.existing, ...touched.added].map((f) => f.split('/').slice(0, -1).join('/') || '.'));
  if (modules.size > 2) factors.push({ name: 'cross-module', weight: 1, evidence: `${modules.size} directories: ${[...modules].slice(0, 5).join(', ')}` });

  const critical = [...touched.existing, ...touched.added].filter((f) => matchAnyForbidden(f, repo.criticalPaths ?? []));
  if (critical.length) factors.push({ name: CRITICAL_PATHS, weight: 3, evidence: `touches ${critical.slice(0, 3).join(', ')}${critical.length > 3 ? ', …' : ''}` });

  if (repo.files.length > 2000) factors.push({ name: 'large codebase', weight: 1, evidence: `${repo.files.length} tracked files` });
  const prose = proseLength(text);
  if (prose > 4000) factors.push({ name: 'long request', weight: 1, evidence: `${prose} prose chars` });
  const score = Math.min(10, factors.reduce((s, f) => s + f.weight, 0));
  const track: Track = score <= 2 ? 'XS' : score <= 4 ? 'S' : score <= 6 ? 'M' : score <= 8 ? 'L' : 'XL';
  return { score, track, factors, rationale: factors.length ? `Score ${score}/10 from: ${factors.map((f) => f.name).join(', ')}.` : 'Small, low-risk change with no risk domains detected.' };
}

/** Tracked files at the repo's base ref, read from the factory mirror (never the user's checkout). */
export async function repoFiles(deps: FactoryDeps, repo: RepoSpec): Promise<string[]> {
  const mirror = join(deps.config.home, 'mirrors', `${repo.id}.git`);
  if (!existsSync(mirror)) return [];
  try {
    return await treeFiles(mirror, repo.defaultBranch ?? 'HEAD');
  } catch {
    return [];
  }
}

export interface PlanProposal {
  track: Track;
  stages: string[];
  maxSlices: number;
  needsApproval: boolean;
  budgets: { maxChangedLines: number; maxFiles: number };
  drivers: Record<string, string>;
  /** Paths a human granted this work item beyond the repo's source globs, protected ones included. */
  grants: string[];
}

/** Paths no grant can open: git internals and the decoy credentials. */
const NEVER_GRANTABLE = ['.git', '.factory-decoy'];
const CATCH_ALL = new Set(['*', '**', '**/*', '*/**']);
const NEVER_PROBES = NEVER_GRANTABLE.flatMap((d) => [d, `${d}/config`, `${d}/hooks/pre-commit`, `${d}/credentials.env`]);

/** Normalise user-given grant globs. Drops empty ones, absolute or escaping paths, and any that would reach NEVER_GRANTABLE. */
export function sanitizeGrants(globs: unknown): string[] {
  if (!Array.isArray(globs)) return [];
  const out = new Set<string>();
  for (const g of globs) {
    const glob = String(g).trim().replace(/^\.\//, '');
    if (!glob || glob.startsWith('/') || glob.split('/').includes('..')) continue;
    if (CATCH_ALL.has(glob)) continue; // a grant names what to open, never everything
    if (NEVER_GRANTABLE.some((d) => glob === d || glob.startsWith(`${d}/`)) || NEVER_PROBES.some((p) => matchAny(p, [glob]))) continue;
    out.add(glob);
  }
  return [...out];
}

const touchesCriticalPaths = (c: ComplexityAssessment) => c.factors.some((f) => f.name === CRITICAL_PATHS);

/** What a work item is for, when it is narrower than a general change. */
export type WorkKind = 'tests-only';

function approvalReason(deps: FactoryDeps, c: ComplexityAssessment, plan: PlanProposal, dependsOn: string[]): string {
  if (dependsOn.length) return 'this work builds on other work items: merge the PRs of the work items it builds on first';
  if (plan.grants.length) return 'this work has path grants';
  if (touchesCriticalPaths(c)) return 'this work touches critical paths';
  if (trackAtLeast(c.track, deps.config.pipeline.planApprovalFrom)) return `track ≥ ${deps.config.pipeline.planApprovalFrom}`;
  return 'this work must not change behaviour';
}

export function proposePlan(deps: FactoryDeps, c: ComplexityAssessment, manifest: EnvironmentManifest, grants: string[] = [], dependsOn: string[] = [], kind?: WorkKind): PlanProposal {
  const design = trackAtLeast(c.track, 'M');
  const writers = kind === 'tests-only' ? ['mistake-planner', 'test-engineer'] : ['test-engineer', 'developer'];
  const stages = ['spec-writer', ...(design ? ['architect'] : []), ...writers, 'reviewer', 'security', 'integrator', 'auditor'];
  const drivers: Record<string, string> = {};
  for (const s of stages) if (s !== 'integrator') drivers[s] = deps.drivers.forRole(s).name;
  return {
    track: c.track,
    stages,
    maxSlices: c.track === 'L' ? 3 : c.track === 'M' ? 2 : 1,
    // A grant widens what agents may change, so a human always approves the plan.
    // So does work that touches a repo's critical paths, builds on other work items, or must not change behaviour.
    needsApproval: grants.length > 0 || dependsOn.length > 0 || touchesCriticalPaths(c) || trackAtLeast(c.track, deps.config.pipeline.planApprovalFrom) || kind !== undefined,
    budgets: { maxChangedLines: Math.min(manifest.constraints.maxChangedLines, deps.config.budgets.maxChangedLines), maxFiles: Math.min(manifest.constraints.maxFiles, deps.config.budgets.maxFiles) },
    drivers,
    grants,
  };
}

// ── Work-item conversation ─────────────────────────────────────────────────────────

export const workStream = (id: string) => `work:${id}`;

function say(deps: FactoryDeps, workId: string, text: string, data: Record<string, unknown> = {}) {
  deps.ledger.append({ stream: workStream(workId), type: 'work.message', actor: 'agent:supervisor', payload: { from: 'supervisor', text, ...data } });
}

export interface WorkState {
  id: string;
  title: string;
  repoId?: string;
  request: string;
  spec?: Spec;
  specAccepted: boolean;
  scope?: ScopeAssessment;
  complexity?: ComplexityAssessment;
  plan?: PlanProposal;
  grants: string[];
  /** The issue this work came from, read by the factory at submission. */
  issue?: IssueLink;
  /** The split parent this work was created from. */
  parentId?: string;
  /** Work ids this work builds on. */
  dependsOn: string[];
  /** What this work is for, when it is narrower than a general change. */
  kind?: WorkKind;
  /** Dependency finding messages a person accepted for this work (from `work.packages.accepted`). */
  acceptedPackages: string[];
  /** Child works created when this work's split was approved. */
  children?: { key: string; workId: string }[];
  status: 'scoping' | 'drafting-spec' | 'needs-info' | 'splitting' | 'split-proposed' | 'split' | 'blocked' | 'awaiting-approval' | 'queued' | 'running' | 'done' | 'rejected' | 'halted' | 'failed';
  /** The Architect's proposed split of an XL request into smaller work items. */
  split?: { items: { key: string; title: string; request: string; dependsOn: string[] }[] };
  runIds: string[];
}

export function loadWork(deps: FactoryDeps, id: string): WorkState | undefined {
  let w: WorkState | undefined;
  for (const ev of deps.ledger.stream(workStream(id))) {
    const p = ev.payload as Record<string, any>;
    switch (ev.type) {
      case 'work.created': w = { id, title: p.title, repoId: p.repoId, request: p.request, specAccepted: false, status: 'scoping', runIds: [], grants: p.grants ?? [], dependsOn: p.dependsOn ?? [], acceptedPackages: [], ...(p.issue ? { issue: p.issue } : {}), ...(p.parentId ? { parentId: p.parentId } : {}), ...(p.kind ? { kind: p.kind } : {}) }; break;
      case 'work.request.amended': if (w) w.request = p.request; break;
      case 'work.spec.drafted': if (w) { w.spec = p.spec; w.status = 'needs-info'; } break;
      case 'work.spec.accepted': if (w) w.specAccepted = true; break;
      case 'work.scope.assessed': if (w) { w.scope = p.assessment; w.status = p.assessment.ready ? 'scoping' : 'needs-info'; } break;
      case 'work.complexity.assessed': if (w) w.complexity = p.assessment; break;
      case 'work.plan.proposed': if (w) { w.plan = p.plan; w.status = p.plan.needsApproval ? 'awaiting-approval' : 'queued'; } break;
      case 'work.plan.approved': if (w) w.status = 'queued'; break;
      case 'work.split.needed': if (w) w.status = 'splitting'; break;
      case 'work.split.proposed': if (w) { w.split = { items: p.items }; w.status = 'split-proposed'; } break;
      case 'work.split.approved': if (w) { w.children = p.children; w.status = 'split'; } break;
      case 'work.blocked': if (w) w.status = 'blocked'; break;
      case 'work.rejected': if (w) w.status = 'rejected'; break;
      case 'work.dispatched': if (w) { w.runIds.push(p.runId); w.status = 'running'; } break;
      case 'work.finished': if (w) w.status = p.status; break;
      case 'work.packages.accepted': if (w) w.acceptedPackages.push(...p.findings); break;
    }
  }
  return w;
}

export function createWork(deps: FactoryDeps, input: { title: string; request: string; repoId?: string; mode: 'spec' | 'request'; grants?: string[]; issue?: IssueLink; parentId?: string; dependsOn?: string[]; picked?: boolean; kind?: WorkKind }): string {
  const id = newId('wk');
  const { text, redacted } = redactSecrets(input.request);
  const lineage = { ...(input.parentId ? { parentId: input.parentId } : {}), ...(input.dependsOn?.length ? { dependsOn: input.dependsOn } : {}) };
  const picked = input.picked === true;
  deps.ledger.append({ stream: workStream(id), type: 'work.created', actor: picked ? 'factory:picker' : 'user', payload: { title: input.title, request: text, repoId: input.repoId ?? null, mode: input.mode, grants: sanitizeGrants(input.grants), redactedSecrets: redacted, ...(input.issue ? { issue: input.issue } : {}), ...lineage, ...(picked ? { picked: true } : {}), ...(input.kind ? { kind: input.kind } : {}) } });
  deps.ledger.append({ stream: workStream(id), type: 'work.message', actor: 'user', payload: { from: 'user', text } });
  return id;
}

/** Task text for the Supervisor's Definition-of-Ready check. */
export const SUPERVISOR_TASK = [
  'Decide whether work on this request can start. You can\'t see the code. The spec writer who comes next reads the whole repository, settles the details and writes down what it assumed.',
  'Ready means: it is clear what should change and why, and one can tell from the outside whether it works.',
  'Ask at most 5 precise questions, and only about what the requester alone can decide and a wrong guess would get wrong: a missing amount, limit or period, who it is for, which of two contradicting statements holds, what may be lost for good.',
  'Don\'t ask what the code answers (names, types, fields, formats, what exists, how it behaves today), nor about details with a usual answer (empty or invalid input, order, wording, status codes, where a test goes). List those under `missing`; they don\'t make a request less ready.',
  'Set `ready` to false exactly when you ask a question.',
].join('\n');

/**
 * Supervisor intake loop: Definition of Ready → (optional spec drafting) → complexity → plan.
 * Returns the new state; dispatching is the orchestrator's job.
 */
export async function assess(deps: FactoryDeps, workId: string, manifest: EnvironmentManifest | undefined): Promise<WorkState> {
  const w = loadWork(deps, workId);
  if (!w) throw new Error(`unknown work ${workId}`);
  if (!manifest) {
    say(deps, workId, 'The landscape isn\'t verified yet. Complete **Setup** with the Analyst first, so I know which repos are factory-ready.');
    return loadWork(deps, workId)!;
  }
  const repo = manifest.repos.find((r) => r.id === w.repoId) ?? (manifest.repos.length === 1 ? manifest.repos[0] : undefined);
  const trace = { traceId: newTraceId(), spanId: newSpanId() };

  // 1. Deterministic rubric, then an LLM pass that may only ADD questions.
  const rubric = scopeRubric(w.request, repo, w.specAccepted ? w.spec : undefined);
  let assessment = rubric;
  const llm = await runAgent<ScopeAssessment>(deps, {
    contract: contractFor('supervisor', { config: deps.config }),
    stream: workStream(workId), stageId: newId('sv'), trace,
    task: SUPERVISOR_TASK,
    artifacts: { 'work-request': w.specAccepted && w.spec ? specToMarkdown(w.spec) : w.request, 'repo-profile': repo ? { id: repo.id, defaultBranch: repo.defaultBranch, testCommand: repo.testCommand, sourceGlobs: repo.sourceGlobs } : 'none selected' },
    hints: { rubric }, issuedFor: { workId },
  });
  if (llm.ok && llm.output) {
    assessment = {
      ready: rubric.ready && llm.output.ready,
      score: Math.min(rubric.score, llm.output.score),
      missing: [...new Set([...rubric.missing, ...llm.output.missing])],
      vagueTerms: [...new Set([...rubric.vagueTerms, ...llm.output.vagueTerms])],
      questions: [...new Set([...rubric.questions, ...llm.output.questions])].slice(0, 5),
    };
  }
  deps.ledger.append({ stream: workStream(workId), type: 'work.scope.assessed', actor: 'agent:supervisor', payload: { assessment, repoId: repo?.id ?? null } });

  if (!assessment.ready) {
    say(deps, workId, `Scope readiness **${assessment.score}/100**: not ready to dispatch.\n\n${assessment.questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}\n\nAnswer below, or ask me to **draft the spec** and I'll have the Spec Writer propose one for you to accept.`, { kind: 'questions' });
    return loadWork(deps, workId)!;
  }

  // 2. Complexity → track → plan
  const files = await repoFiles(deps, repo!);
  const maxFiles = Math.min(manifest.constraints.maxFiles, deps.config.budgets.maxFiles);
  const complexity = complexityScore(w.specAccepted && w.spec ? specToMarkdown(w.spec) : w.request, w.specAccepted ? w.spec : undefined, { files, maxFiles, criticalPaths: criticalPathsFor(deps.config, repo!.id) });
  deps.ledger.append({ stream: workStream(workId), type: 'work.complexity.assessed', actor: 'agent:supervisor', payload: { assessment: complexity, repoFileCount: files.length } });
  if (complexity.track === 'XL') {
    deps.ledger.append({ stream: workStream(workId), type: 'work.split.needed', actor: 'agent:supervisor', payload: { score: complexity.score } });
    say(deps, workId, `Complexity **${complexity.score}/10 (XL)**. That's too large to ship as small, safe PRs. ${complexity.rationale} Asking the **Architect** to propose a split into independent work items…`);
    return loadWork(deps, workId)!;
  }
  const plan = proposePlan(deps, complexity, manifest, w.grants, w.dependsOn, w.kind);
  const reason = shadowStart(
    { policies: deps.policies, blobs: deps.blobs, record: (type, payload) => deps.ledger.append({ stream: workStream(workId), type, actor: 'factory:policy', payload }) },
    workId,
    { track: complexity.track, approvalFrom: deps.config.pipeline.planApprovalFrom, grants: plan.grants, dependsOn: w.dependsOn, touchesCriticalPaths: touchesCriticalPaths(complexity), noBehaviourChange: w.kind !== undefined },
    plan.needsApproval ? approvalReason(deps, complexity, plan, w.dependsOn) : undefined,
  );
  plan.needsApproval = reason !== undefined;
  deps.ledger.append({ stream: workStream(workId), type: 'work.plan.proposed', actor: 'agent:supervisor', payload: { plan, repoId: repo!.id } });
  say(
    deps, workId,
    `Scope **${assessment.score}/100** ✓. Complexity **${complexity.score}/10 → track ${complexity.track}**. ${complexity.rationale}\n\n` +
      `Plan: ${plan.stages.join(' → ')}, up to ${plan.maxSlices} slice(s), each ≤ ${plan.budgets.maxChangedLines} lines / ${plan.budgets.maxFiles} files.\n\n` +
      (plan.grants.length ? `Granted paths (may be changed even if protected): ${plan.grants.map((g) => `\`${g}\``).join(', ')}.\n\n` : '') +
      (reason !== undefined ? `**Your approval is required** before I dispatch (${reason}).` : 'Dispatching now.'),
    { kind: 'plan' },
  );
  return loadWork(deps, workId)!;
}

/** User replies to the supervisor: amend the request and re-assess. */
export async function reply(deps: FactoryDeps, workId: string, rawText: string, manifest: EnvironmentManifest | undefined): Promise<WorkState> {
  amendRequest(deps, workId, rawText);
  return assess(deps, workId, manifest);
}

/** Records the user's reply and adds it to the work's request. */
export function amendRequest(deps: FactoryDeps, workId: string, rawText: string): void {
  const w = loadWork(deps, workId);
  if (!w) throw new Error(`unknown work ${workId}`);
  const { text } = redactSecrets(rawText);
  deps.ledger.append({ stream: workStream(workId), type: 'work.message', actor: 'user', payload: { from: 'user', text } });
  deps.ledger.append({ stream: workStream(workId), type: 'work.request.amended', actor: 'user', payload: { request: `${w.request}\n\n${text}` } });
}

export function acceptSpec(deps: FactoryDeps, workId: string): void {
  deps.ledger.append({ stream: workStream(workId), type: 'work.spec.accepted', actor: 'user', payload: {} });
}

export function approvePlan(deps: FactoryDeps, workId: string): void {
  deps.ledger.append({ stream: workStream(workId), type: 'work.plan.approved', actor: 'user', payload: {} });
}
