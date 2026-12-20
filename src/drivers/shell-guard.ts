/**
 * Claude Code PreToolUse hook for Bash, installed whenever an agent has a shell.
 * A `Bash(npm test *)` permission rule lets any argument through, so this blocks every line the tripwire would
 * count as a violation. It never approves: the CLI's own permission rules still decide.
 *
 *   node shell-guard.ts <base64url JSON of { shell, shellFileGlobs }>   (hook input on stdin; exit 2 blocks)
 */
import { readFileSync } from 'node:fs';
import { shellRules } from '../contracts/test-file.ts';
import { shellLineAllowed } from '../safety/tripwires.ts';

const policy = JSON.parse(Buffer.from(process.argv[2], 'base64url').toString('utf8'));
const command = JSON.parse(readFileSync(0, 'utf8')).tool_input?.command;
if (typeof command !== 'string' || !shellLineAllowed(command, policy)) {
  console.error(`Not in your contract. Run only: ${policy.shell.map((c: string) => `\`${c}\``).join(', ')}. ${shellRules(policy.shell, policy.shellFileGlobs)}`);
  process.exit(2);
}
