import { newId } from '../core/canonical.ts';
import { trackAtLeast, type Track } from '../core/config.ts';
import { newSpanId, newTraceId } from '../core/telemetry.ts';
import { contractFor } from '../contracts/roles.ts';
import type { ComplexityAssessment, EnvironmentManifest, RepoSpec, ScopeAssessment, Spec } from '../contracts/schemas.ts';
import { redactSecrets } from '../safety/scanners.ts';
import type { FactoryDeps } from './deps.ts';
import { runAgent } from './runtime.ts';

/** Deterministic Definition-of-Ready rubric. The LLM can add questions but never lower the bar. */
const VAGUE = ['fast', 'faster', 'quick', 'robust', 'user-friendly', 'intuitive', 'etc', 'somehow', 'maybe', 'simple', 'better', 'improve', 'nice', 'modern', 'scalable', 'seamless', 'asap'];

export function specToMarkdown(spec: Spec): string {
  return [
    `# ${spec.title}`,
    `## Problem\n${spec.problem}`,
    `## Goals\n${spec.goals.map((g) => `- ${g}`).join('\n')}`,
    `## Non-goals\n${spec.nonGoals.map((g) => `- ${g}`).join('\n') || '- (none)'}`,
    `## Acceptance criteria\n${spec.acceptanceCriteria.map((a) => `- **${a.id}** ${a.scenario}: Given ${a.given}, When ${a.when}, Then ${a.then}`).join('\n')}`,
    `## Constraints\n${spec.constraints.map((g) => `- ${g}`).join('\n') || '- (none)'}`,
  ].join('\n\n');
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
  ['cryptography', /\b(crypt|encrypt|decrypt|sign(ing|ature)|hash(ing)?|tls|certificate)\b/i, 2],
  ['payments / billing', /\b(payment|billing|invoice|charge|refund|stripe)\b/i, 2],
  ['data migration / schema', /\b(migration|schema|database|ddl|backfill)\b/i, 2],
  ['concurrency', /\b(concurren|race condition|thread|lock|queue|async worker)\b/i, 1],
  ['public API / breaking change', /\b(public api|breaking|endpoint|deprecat|versioning)\b/i, 1],
  ['new dependency', /\b(new dependenc|add (a )?(library|package)|install)\b/i, 1],
  ['permissions / access control', /\b(permission|rbac|role-based|access control|admin)\b/i, 2],
];

export function complexityScore(text: string, spec: Spec | undefined, fileCount: number): ComplexityAssessment {
  const factors: ComplexityAssessment['factors'] = [];
  const acs = spec?.acceptanceCriteria.length ?? text.split('\n').filter((l) => /\b(given|then|should|must)\b/i.test(l)).length;
  if (acs > 6) factors.push({ name: 'many acceptance criteria', weight: 2, evidence: `${acs} ACs` });
  else if (acs > 3) factors.push({ name: 'several acceptance criteria', weight: 1, evidence: `${acs} ACs` });
  for (const [name, re, weight] of RISK_DOMAINS) {
    const m = re.exec(text);
    if (m) factors.push({ name, weight, evidence: `mentions "${m[0]}"` });
  }
  const paths = new Set(text.match(/\b[\w-]+\/[\w./-]+\.\w+\b/g) ?? []);
  if (paths.size > 3) factors.push({ name: 'cross-module', weight: 1, evidence: `${paths.size} distinct paths referenced` });
  if (fileCount > 2000) factors.push({ name: 'large codebase', weight: 1, evidence: `${fileCount} tracked files` });
  if (text.length > 4000) factors.push({ name: 'long request', weight: 1, evidence: `${text.length} chars` });
  const score = Math.min(10, factors.reduce((s, f) => s + f.weight, 0));
  const track: Track = score <= 2 ? 'XS' : score <= 4 ? 'S' : score <= 6 ? 'M' : score <= 8 ? 'L' : 'XL';
  return { score, track, factors, rationale: factors.length ? `Score ${score}/10 from: ${factors.map((f) => f.name).join(', ')}.` : 'Small, low-risk change with no risk domains detected.' };
}

export interface PlanProposal {
  track: Track;
  stages: string[];
  maxSlices: number;
  needsApproval: boolean;
  budgets: { maxChangedLines: number; maxFiles: number };
  drivers: Record<string, string>;
}

export function proposePlan(deps: FactoryDeps, c: ComplexityAssessment, manifest: EnvironmentManifest): PlanProposal {
  const design = trackAtLeast(c.track, 'M');
  const stages = ['spec-writer', ...(design ? ['architect'] : []), 'test-engineer', 'developer', 'reviewer', 'security', 'integrator', 'auditor'];
  const drivers: Record<string, string> = {};
  for (const s of stages) if (s !== 'integrator') drivers[s] = deps.drivers.forRole(s).name;
  return {
    track: c.track,
    stages,
    maxSlices: c.track === 'L' ? 3 : c.track === 'M' ? 2 : 1,
    needsApproval: trackAtLeast(c.track, deps.config.pipeline.planApprovalFrom),
    budgets: { maxChangedLines: Math.min(manifest.constraints.maxChangedLines, deps.config.budgets.maxChangedLines), maxFiles: Math.min(manifest.constraints.maxFiles, deps.config.budgets.maxFiles) },
    drivers,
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
  status: 'scoping' | 'drafting-spec' | 'needs-info' | 'awaiting-approval' | 'queued' | 'running' | 'done' | 'rejected' | 'halted' | 'failed';
  runIds: string[];
}

export function loadWork(deps: FactoryDeps, id: string): WorkState | undefined {
  let w: WorkState | undefined;
  for (const ev of deps.ledger.stream(workStream(id))) {
    const p = ev.payload as Record<string, any>;
    switch (ev.type) {
      case 'work.created': w = { id, title: p.title, repoId: p.repoId, request: p.request, specAccepted: false, status: 'scoping', runIds: [] }; break;
      case 'work.request.amended': if (w) w.request = p.request; break;
      case 'work.spec.drafted': if (w) { w.spec = p.spec; w.status = 'needs-info'; } break;
      case 'work.spec.accepted': if (w) w.specAccepted = true; break;
      case 'work.scope.assessed': if (w) { w.scope = p.assessment; w.status = p.assessment.ready ? 'scoping' : 'needs-info'; } break;
      case 'work.complexity.assessed': if (w) w.complexity = p.assessment; break;
      case 'work.plan.proposed': if (w) { w.plan = p.plan; w.status = p.plan.needsApproval ? 'awaiting-approval' : 'queued'; } break;
      case 'work.plan.approved': if (w) w.status = 'queued'; break;
      case 'work.rejected': if (w) w.status = 'rejected'; break;
      case 'work.dispatched': if (w) { w.runIds.push(p.runId); w.status = 'running'; } break;
      case 'work.finished': if (w) w.status = p.status; break;
    }
  }
  return w;
}

export function createWork(deps: FactoryDeps, input: { title: string; request: string; repoId?: string; mode: 'spec' | 'request' }): string {
  const id = newId('wk');
  const { text, redacted } = redactSecrets(input.request);
  deps.ledger.append({ stream: workStream(id), type: 'work.created', actor: 'user', payload: { title: input.title, request: text, repoId: input.repoId ?? null, mode: input.mode, redactedSecrets: redacted } });
  deps.ledger.append({ stream: workStream(id), type: 'work.message', actor: 'user', payload: { from: 'user', text } });
  return id;
}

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
    task: 'Assess whether this work request meets the Definition of Ready. Ask at most 5 precise questions for anything missing or ambiguous.',
    artifacts: { 'work-request': w.specAccepted && w.spec ? specToMarkdown(w.spec) : w.request, 'repo-profile': repo ? { id: repo.id, testCommand: repo.testCommand, sourceGlobs: repo.sourceGlobs } : 'none selected' },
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
  const complexity = complexityScore(w.specAccepted && w.spec ? specToMarkdown(w.spec) : w.request, w.specAccepted ? w.spec : undefined, 0);
  deps.ledger.append({ stream: workStream(workId), type: 'work.complexity.assessed', actor: 'agent:supervisor', payload: { assessment: complexity } });
  if (complexity.track === 'XL') {
    deps.ledger.append({ stream: workStream(workId), type: 'work.rejected', actor: 'agent:supervisor', payload: { reason: 'XL: split into smaller work items' } });
    say(deps, workId, `Complexity **${complexity.score}/10 (XL)**. That's too large to ship as small, safe PRs. ${complexity.rationale} Please split it into independent work items.`);
    return loadWork(deps, workId)!;
  }
  const plan = proposePlan(deps, complexity, manifest);
  deps.ledger.append({ stream: workStream(workId), type: 'work.plan.proposed', actor: 'agent:supervisor', payload: { plan, repoId: repo!.id } });
  say(
    deps, workId,
    `Scope **${assessment.score}/100** ✓. Complexity **${complexity.score}/10 → track ${complexity.track}**. ${complexity.rationale}\n\n` +
      `Plan: ${plan.stages.join(' → ')}, up to ${plan.maxSlices} slice(s), each ≤ ${plan.budgets.maxChangedLines} lines / ${plan.budgets.maxFiles} files.\n\n` +
      (plan.needsApproval ? '**Your approval is required** before I dispatch (track ≥ ' + deps.config.pipeline.planApprovalFrom + ').' : 'Dispatching now.'),
    { kind: 'plan' },
  );
  return loadWork(deps, workId)!;
}

/** User replies to the supervisor: amend the request and re-assess. */
export async function reply(deps: FactoryDeps, workId: string, rawText: string, manifest: EnvironmentManifest | undefined): Promise<WorkState> {
  const w = loadWork(deps, workId);
  if (!w) throw new Error(`unknown work ${workId}`);
  const { text } = redactSecrets(rawText);
  deps.ledger.append({ stream: workStream(workId), type: 'work.message', actor: 'user', payload: { from: 'user', text } });
  deps.ledger.append({ stream: workStream(workId), type: 'work.request.amended', actor: 'user', payload: { request: `${w.request}\n\n${text}` } });
  return assess(deps, workId, manifest);
}

export function acceptSpec(deps: FactoryDeps, workId: string): void {
  deps.ledger.append({ stream: workStream(workId), type: 'work.spec.accepted', actor: 'user', payload: {} });
}

export function approvePlan(deps: FactoryDeps, workId: string): void {
  deps.ledger.append({ stream: workStream(workId), type: 'work.plan.approved', actor: 'user', payload: {} });
}
