/**
 * Claude Code PreToolUse hook for Bash, installed only when the contract has a single-test-file command.
 * A `Bash(node --test *)` permission rule can't say "one test file and nothing else", so this blocks any line the
 * tripwire would count as a violation. It never approves: the CLI's own permission rules still decide.
 *
 *   node shell-guard.ts <base64url JSON of { shell, shellFileGlobs }>   (hook input on stdin; exit 2 blocks)
 */
import { readFileSync } from 'node:fs';
import { shellLineAllowed } from '../safety/tripwires.ts';

const policy = JSON.parse(Buffer.from(process.argv[2], 'base64url').toString('utf8'));
const command = JSON.parse(readFileSync(0, 'utf8')).tool_input?.command;
if (typeof command !== 'string' || !shellLineAllowed(command, policy)) {
  console.error(`Not in your contract. Run only: ${policy.shell.map((c: string) => `\`${c}\``).join(', ')}. {file} is exactly one repo-relative test file matching ${policy.shellFileGlobs.join(', ')}, unquoted, with no other arguments or redirects (2>&1 and pipes into grep/head/tail are fine).`);
  process.exit(2);
}
