import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { newId, randomToken } from '../core/canonical.ts';
import { criticalPathsFor } from '../core/config.ts';
import { newSpanId, type SpanContext } from '../core/telemetry.ts';
import { issue, summarize, type AgentContract, type IssuedContract } from '../contracts/contract.ts';
import { systemPromptFor } from '../contracts/playbooks.ts';
import { jsonSchemaFor } from '../contracts/schemas.ts';
import { SHELL_FACTS, type ShellFacts } from '../drivers/claude-code.ts';
import type { DriverEvent } from '../drivers/types.ts';
import { schemaGate, type GateResult } from '../safety/gates.ts';
import { redactSecrets } from '../safety/scanners.ts';
import { TripwireMonitor, type Trip } from '../safety/tripwires.ts';
import type { StageClaims } from '../sandbox/credential.ts';
import { scrubbedEnv } from '../sandbox/env.ts';
import { openAgentSandbox } from '../sandbox/runs.ts';
import type { RepoSpec } from '../contracts/schemas.ts';
import { plantDecoy } from '../sandbox/workspace.ts';
import { buildContext, type Artifacts } from './context.ts';
import type { FactoryDeps } from './deps.ts';
import type { Shadow } from './shadow.ts';
import { shadowCommands, shadowConnections } from './shadow-network.ts';
import { toolShadow } from './shadow-tools.ts';

export interface AgentInvocation {
  contract: AgentContract;
  stream: string;
  stageId: string;
  trace: SpanContext;
  task: string;
  artifacts: Artifacts;
  /** Stage worktree. Omit for no-tool agents: they get an empty scratch directory. */
  cwd?: string;
  /** The repo whose commands the agent may run through `factory-run`, with its real commands. */
  repo?: RepoSpec;
  hints?: Record<string, unknown>;
  issuedFor: IssuedContract['issuedFor'];
  /** Paths the protected-path tripwire guards; defaults to the factory-wide list. */
  protectedPaths?: string[];
  /** Paths a human granted this work item; exempt from the protected-path tripwire. */
  grants?: string[];
  /** The run's cancellation signal: aborting it aborts the agent, and nothing more is recorded for it. */
  signal?: AbortSignal;
  /** The run's track, bound into the stage credential. */
  track?: string;
  /** The slice this stage works on, if any, bound into the stage credential. */
  sliceId?: string;
  /** The stage's test globs, used as the `tests` path set when the policies judge tool calls in shadow mode. */
  testGlobs?: string[];
}

/** How long a stage credential outlives the contract's timeout. */
const CREDENTIAL_GRACE_MS = 60_000;

/** Claims for one agent turn's stage credential. Each call gets a fresh nonce, so no two turns share a credential. */
export function stageClaims(
  inv: Pick<AgentInvocation, 'stream' | 'stageId' | 'issuedFor' | 'track' | 'sliceId'>,
  contract: IssuedContract, driver: string, looseShell: boolean, grants: string[], now: number,
  policyHash?: string,
): StageClaims {
  return {
    runId: inv.issuedFor.runId ?? inv.stream.replace(/[^A-Za-z0-9_-]/g, '_'),
    stageId: inv.stageId,
    workId: inv.issuedFor.workId ?? '',
    role: contract.role,
    driver,
    looseShell,
    contractId: contract.contractId,
    contractHash: contract.hash,
    track: inv.track ?? '',
    ...(inv.sliceId === undefined ? {} : { sliceId: inv.sliceId }),
    grants,
    ...(policyHash === undefined ? {} : { policyHash }),
    nonce: randomToken(12),
    issuedAt: now,
    expiresAt: now + contract.budgets.timeoutMs + CREDENTIAL_GRACE_MS,
  };
}

export interface AgentOutcome<T = unknown> {
  ok: boolean;
  output?: T;
  error?: string;
  /** The driver's own error, present only when the driver failed with one. */
  driverError?: string;
  contract: IssuedContract;
  monitor: TripwireMonitor;
  trips: Trip[];
  gate: GateResult;
  usage: { inputTokens: number; outputTokens: number; costUsd: number; turns: number };
  durationMs: number;
  principal: string;
  credentialId: string;
}

/** How long one run of the repo's test or lint command may take, for the factory and for agents. */
export const testRunTimeout = (config: FactoryDeps['config']) => Math.min(config.budgets.testRunTimeoutMs ?? config.budgets.stageTimeoutMs, config.budgets.stageTimeoutMs);

/**
 * Run one agent under one contract. Every step is written to the ledger:
 * contract.issued → identity.issued → context.provided → tripwire.armed → agent.telemetry* → tripwire.tripped* → agent.output → gate.evaluated
 */
export async function runAgent<T = unknown>(deps: FactoryDeps, inv: AgentInvocation): Promise<AgentOutcome<T>> {
  const { ledger, blobs, telemetry, config } = deps;
  const started = Date.now();
  const role = inv.contract.role;
  const actor = `agent:${role}`;
  const span: SpanContext = { traceId: inv.trace.traceId, spanId: newSpanId(), parentSpanId: inv.trace.spanId };
  const contract = issue(inv.contract, inv.issuedFor);
  const driver = deps.drivers.forRole(role);

  ledger.append({ stream: inv.stream, type: 'contract.issued', actor: 'agent:supervisor', payload: { stageId: inv.stageId, role, driver: driver.name, contract, policyHash: deps.policies.hash } });

  const grants = inv.grants ?? [];
  const looseShell = driver.looseShell ?? false;
  // One credential per turn; only its identity is recorded, never the token.
  const cred = deps.credentials.issue(stageClaims(inv, contract, driver.name, looseShell, grants, Date.now(), deps.policies.hash));
  const who = { principal: cred.principal, credentialId: cred.credentialId };
  ledger.append({ stream: inv.stream, type: 'identity.issued', actor: 'factory', payload: { stageId: inv.stageId, role, ...who, claims: cred.claims } });

  const ctx = buildContext(contract, inv.artifacts, inv.task);
  const contextHash = blobs.put(ctx.prompt);
  ledger.append({ stream: inv.stream, type: 'context.provided', actor: 'factory', payload: { stageId: inv.stageId, role, provided: ctx.provided, withheld: ctx.withheld, contextHash, bytes: ctx.prompt.length } });

  let scratch: string | undefined;
  const cwd = inv.cwd ?? (scratch = join(config.home, 'scratch', newId('sc')));
  mkdirSync(cwd, { recursive: true });
  const canary = `FCANARY${randomToken(18)}`;
  if (inv.cwd && contract.tools.allow.length) plantDecoy(cwd, canary);

  const abort = new AbortController();
  const protectedPaths = inv.protectedPaths ?? config.protectedPaths;
  const monitor = new TripwireMonitor({
    contract,
    canary,
    cwd,
    protectedPaths,
    grants,
    looseShell,
    abort: () => abort.abort(),
    onTrip: (t) => ledger.append({ stream: inv.stream, type: 'tripwire.tripped', actor: 'factory:tripwire', payload: { stageId: inv.stageId, role, ...t, ...who } }),
  });
  // The monitor's inputs (never the canary), so its decisions can be replayed.
  const cwdReal = existsSync(cwd) ? realpathSync(cwd) : cwd;
  const track = inv.track ?? '';
  const testGlobs = inv.testGlobs ?? [];
  const criticalPaths = inv.repo ? criticalPathsFor(config, inv.repo.id) : [];
  ledger.append({ stream: inv.stream, type: 'tripwire.armed', actor: 'factory', payload: { stageId: inv.stageId, role, cwd, cwdReal, protectedPaths, grants, looseShell, track, testGlobs, criticalPaths } });

  /** Store the full serialised tool input; a failed write must not stop the stage. */
  const inputHash = (serialised: string): { 'tool.input_hash'?: string } => {
    try { return { 'tool.input_hash': blobs.put(serialised) }; } catch { return {}; }
  };

  /** The start of an agent's text for the ledger; a longer text is stored whole under `text_hash`. Both are kept for good, so credentials come out first. */
  const textAttrs = (raw: string, max: number): { text: string; text_hash?: string } => {
    const { text } = redactSecrets(raw);
    if (text.length <= max) return { text };
    try { return { text: text.slice(0, max), text_hash: blobs.put(text) }; } catch { return { text: text.slice(0, max) }; }
  };

  const identityAttrs = { 'agent.principal': who.principal, 'agent.credential_id': who.credentialId };
  let lastTextAt = 0;

  // The policies judge tool calls, connections and `factory-run` calls; their refusals of tool calls raise trips, the others are blocked.
  // Claude Code's Bash calls are also asked about before they run, by its hook (shell-guard.ts), which blocks a refusal. A cancelled run records nothing more.
  const shadow: Shadow = {
    policies: deps.policies, blobs,
    record: (type, payload) => { if (!inv.signal?.aborted) ledger.append({ stream: inv.stream, type, actor: 'factory:policy', payload }); },
  };
  const agent = { runId: cred.claims.runId, stageId: inv.stageId, role, driver: driver.name, looseShell };
  const judgeTool = toolShadow(shadow, {
    ...agent, track, contract,
    sets: { write: contract.fs.write, protected: protectedPaths, granted: grants, tests: testGlobs, critical: criticalPaths },
  }, monitor, (t) => monitor.trip(t));

  const onEvent = (ev: DriverEvent) => {
    const before = monitor.trips.length;
    monitor.onEvent(ev);
    const verdict = judgeTool(ev, monitor.trips.slice(before), before);
    const policyAttrs = verdict ? { 'policy.decision': verdict.decision, 'policy.ids': verdict.policies } : {};
    const base = { 'agent.role': role, 'agent.driver': driver.name, 'stage.id': inv.stageId, ...identityAttrs };
    if (ev.kind === 'tool_use') {
      // Kept for good, so secrets come out first; the count tells a replay that this input isn't the one the monitor saw.
      const { text: input, redacted } = redactSecrets(JSON.stringify(ev.input) ?? 'null');
      telemetry.event(inv.stream, span, 'tool.call', { ...base, 'tool.name': ev.tool, 'tool.category': ev.category, 'tool.input': input.slice(0, 400), ...inputHash(input), ...(redacted ? { 'tool.input_redacted': redacted } : {}), ...policyAttrs });
    } else if (ev.kind === 'usage') {
      telemetry.event(inv.stream, span, 'llm.usage', { ...base, 'llm.input_tokens': ev.inputTokens, 'llm.output_tokens': ev.outputTokens, 'llm.cost_usd': ev.costUsd ?? 0, 'llm.model': ev.model ?? '' });
    } else if (ev.kind === 'text' && Date.now() - lastTextAt > 750) {
      lastTextAt = Date.now();
      telemetry.event(inv.stream, span, 'agent.thought', { ...base, ...textAttrs(ev.text, 400) });
    } else if (ev.kind === 'log' && ev.level !== 'info') {
      telemetry.event(inv.stream, span, 'agent.log', { ...base, level: ev.level, ...textAttrs(ev.text, 400) });
    } else if (ev.kind === 'tool_result' && ev.isError) {
      telemetry.event(inv.stream, span, 'tool.error', { ...base, 'tool.name': ev.tool ?? '', ...textAttrs(ev.text, 300) });
    }
  };

  const denied = new Set<string>();
  // The sandbox gets the credential only when the agent may run the repo's commands through `factory-run`.
  const credential = inv.repo && contract.shell.length ? cred : undefined;
  const sandbox = await openAgentSandbox(config, driver, {
    contract, cwd, env: scrubbedEnv(driver.name, canary), repo: inv.repo, commandTimeoutMs: testRunTimeout(config),
    credentials: deps.credentials, credential,
    onConnect: shadowConnections(shadow, { agent }), onCommand: shadowCommands(shadow, agent, contract),
    onDenied: (target) => {
      if (denied.size >= 50 || denied.has(target)) return;
      denied.add(target);
      telemetry.event(inv.stream, span, 'sandbox.blocked', { 'agent.role': role, 'agent.driver': driver.name, 'stage.id': inv.stageId, ...identityAttrs, target: target.slice(0, 200) });
    },
  });
  const result = await driver.run({
    contract,
    systemPrompt: systemPromptFor(role, summarize(contract)),
    prompt: ctx.prompt,
    outputKind: contract.output,
    outputJsonSchema: jsonSchemaFor(contract.output),
    cwd,
    env: contract.shell.length
      ? { ...sandbox.env, [SHELL_FACTS]: JSON.stringify({ ...agent, track: inv.track ?? '', grants, policyHash: deps.policies.hash } satisfies ShellFacts) }
      : sandbox.env,
    exec: sandbox.exec,
    signal: inv.signal ? AbortSignal.any([abort.signal, inv.signal]) : abort.signal,
    onEvent,
    hints: inv.hints,
  }).finally(() => sandbox.close());
  if (inv.signal?.aborted) {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    throw new Error('run cancelled');
  }

  monitor.scanText(result.rawText, 'final output');
  if (result.output !== undefined) monitor.scanText(JSON.stringify(result.output), 'structured output');
  if (result.usage.turns > contract.budgets.maxTurns) monitor.checkBudget('turn', `${result.usage.turns}/${contract.budgets.maxTurns}`);
  if (result.timedOut) monitor.checkBudget('time', `${contract.budgets.timeoutMs}ms`);
  if (result.usage.costUsd > contract.budgets.maxUsd) monitor.checkBudget('cost', `$${result.usage.costUsd}`);

  const gate = result.output !== undefined ? schemaGate(contract.output, result.output) : { gate: 'schema' as const, passed: false, detail: result.error ?? 'no output' };
  const outputHash = result.output !== undefined ? blobs.put(JSON.stringify(result.output, null, 2)) : undefined;
  const durationMs = Date.now() - started;
  ledger.append({
    stream: inv.stream, type: 'agent.output', actor,
    payload: { stageId: inv.stageId, role, driver: driver.name, ok: result.ok, error: result.error ?? null, outputKind: contract.output, outputHash: outputHash ?? null, output: (result.output as Record<string, unknown>) ?? null, usage: result.usage, durationMs, ...who },
  });
  ledger.append({ stream: inv.stream, type: 'gate.evaluated', actor: 'factory:gate', payload: { stageId: inv.stageId, role, ...gate, value: undefined, ...who } });
  void telemetry.exportSpan(span, `agent.${role}`, started, Date.now(), { 'agent.role': role, 'agent.driver': driver.name, 'llm.cost_usd': result.usage.costUsd, 'tripwires': monitor.trips.length }, result.ok && gate.passed);

  if (scratch) rmSync(scratch, { recursive: true, force: true });
  const ok = result.ok && gate.passed && !monitor.halted;
  return {
    ok,
    output: (gate as { value?: unknown }).value as T | undefined,
    error: ok ? undefined : monitor.halted ? 'halted by tripwire' : result.error ?? gate.detail,
    ...(!result.ok && result.error ? { driverError: result.error } : {}),
    contract,
    monitor,
    trips: monitor.trips,
    gate,
    usage: result.usage,
    durationMs,
    ...who,
  };
}
