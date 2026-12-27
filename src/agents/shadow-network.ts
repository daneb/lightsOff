import type { AgentContract } from '../contracts/contract.ts';
import { agentPrincipal, buildRequest, commandResource, factoryPrincipal, hostResource } from '../safety/policy/request.ts';
import { judgeShellLine } from '../safety/tripwires.ts';
import type { FactoryRunCall, OnConnect } from '../sandbox/runs.ts';
import { judge, permits, type Comparison, type Shadow } from './shadow.ts';

/**
 * The policies judge every connection the gateway checks and every `factory-run` call, next to today's code. The sandbox
 * lets one through only when both allow it. Never throws.
 */

type AgentFacts = Parameters<typeof agentPrincipal>[0];
/** An install names the stage it runs for, or the repo whose setup verification runs it. */
export type Caller = { agent: AgentFacts } | { install: { stageId: string } | { repoId: string } };

/** Different targets recorded per observer, at most. */
const MAX_TARGETS = 50;
/** The longest a DNS name can be. */
const MAX_HOST = 253;

const allowCompared = (allow: boolean): Comparison<{ allow: boolean }> => ({
  today: { allow },
  policy: (d) => ({ allow: d.decision === 'allow' }),
  agree: (a, b) => a.allow === b.allow,
});

/** Judges every connection and answers whether the policies permit it; repeats, hosts too long to be real and targets beyond the cap record nothing. */
export function shadowConnections(s: Shadow, caller: Caller): (...args: Parameters<OnConnect>) => boolean {
  const seen = new Set<string>();
  const silent: Shadow = { ...s, blobs: { put: () => '' }, record: () => {} };
  const head = 'agent' in caller
    ? { check: 'connect', stageId: caller.agent.stageId, role: caller.agent.role }
    : { check: 'connect', ...caller.install };
  return ({ host, port, allowed }, hosts) => {
    const key = `${host.toLowerCase()}:${port}:${allowed}`;
    const fresh = host.length <= MAX_HOST && !seen.has(key) && seen.size < MAX_TARGETS;
    if (fresh) seen.add(key);
    return permits(judge(fresh ? s : silent, head, () => 'agent' in caller
      ? buildRequest(agentPrincipal(caller.agent), 'connect', hostResource(host, port, { driver: hosts, registries: [] }), {})
      : buildRequest(factoryPrincipal('install'), 'connect', hostResource(host, port, { driver: [], registries: hosts }), {}), allowCompared(allowed)));
  };
}

/** Judges every `factory-run` call, repeats included, and answers whether the policies permit it. */
export function shadowCommands(s: Shadow, agent: AgentFacts, contract: Pick<AgentContract, 'shell' | 'shellFileGlobs'>): (c: FactoryRunCall) => boolean {
  return ({ name, line, allowed }) => permits(judge(s, { check: 'run', stageId: agent.stageId, role: agent.role }, () => buildRequest(agentPrincipal(agent), 'run', commandResource(name), {
    shell: { verdict: judgeShellLine(line, contract), escape: false },
  }), allowCompared(allowed)));
}
