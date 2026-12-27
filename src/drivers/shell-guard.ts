/**
 * Claude Code PreToolUse hook for Bash, installed whenever an agent has a shell.
 * A `Bash(npm test *)` permission rule lets any argument through, so this blocks every line the tripwire would
 * count as a violation. It then asks the factory's policies, which must be the set this run started with.
 * It never approves: the CLI's own permission rules still decide.
 *
 *   node shell-guard.ts <base64url JSON of { shell, shellFileGlobs, facts? }>   (hook input on stdin; exit 2 blocks)
 */
import { readFileSync } from 'node:fs';
import { shellRules } from '../contracts/test-file.ts';
import { decide } from '../safety/policy/evaluate.ts';
import { loadPolicies } from '../safety/policy/load.ts';
import { agentPrincipal, buildRequest, shellLineResource, toolContext } from '../safety/policy/request.ts';
import { isEscapeLine, judgeShellLine, shellLineAllowed } from '../safety/tripwires.ts';
import type { ShellFacts } from './claude-code.ts';

function block(message: string): never {
  console.error(message);
  process.exit(2);
}

const policy = JSON.parse(Buffer.from(process.argv[2], 'base64url').toString('utf8'));
const input = JSON.parse(readFileSync(0, 'utf8')).tool_input;
const command = input?.command;
if (typeof command !== 'string' || !shellLineAllowed(command, policy)) {
  block(`Not in your contract. Run only: ${policy.shell.map((c: string) => `\`${c}\``).join(', ')}. ${shellRules(policy.shell, policy.shellFileGlobs)}`);
}

const facts: ShellFacts | undefined = policy.facts;
const set = loadPolicies();
if (!facts || facts.policyHash !== set.hash) block('The policies on disk are not the ones this run started with.');
// The run's trips are not known here; the factory judges the call again with them.
const decision = decide(set.policies, buildRequest(agentPrincipal(facts), 'shell', shellLineResource(command), toolContext({
  track: facts.track, grants: facts.grants, tripwires: 0, input,
  shell: { verdict: judgeShellLine(command, policy), escape: isEscapeLine(command) },
})));
if (decision.decision !== 'allow' || decision.errors.length > 0) {
  const ids = [...new Set([...decision.policies.map((p) => p.id), ...decision.errors.map((e) => e.policy)])];
  block(`Refused by the factory's policies: ${ids.join(', ') || '(none permits it)'}`);
}
