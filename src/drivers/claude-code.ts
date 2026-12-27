import { homedir } from 'node:os';
import { join } from 'node:path';
import type { FactoryConfig } from '../core/config.ts';
import type { AgentContract, Role } from '../contracts/contract.ts';
import { FILE_SLOT } from '../contracts/test-file.ts';
import { exec } from '../sandbox/exec.ts';
import { DECOY_DIR } from '../sandbox/workspace.ts';
import { extractJson, type Driver, type DriverEvent, type DriverRequest, type DriverResult, type ToolCategory } from './types.ts';

const TOOL_CATEGORY: Record<string, ToolCategory> = {
  Read: 'read', Glob: 'search', Grep: 'search', LS: 'search',
  Edit: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit', Write: 'write',
  Bash: 'shell', BashOutput: 'shell', KillShell: 'shell', PowerShell: 'shell',
  WebFetch: 'web', WebSearch: 'web', Task: 'subagent', Agent: 'subagent',
  StructuredOutput: 'answer',
};

export function categorize(tool: string): ToolCategory {
  if (tool.startsWith('mcp__')) return 'mcp';
  return TOOL_CATEGORY[tool] ?? 'other';
}

/** The environment variable through which the runtime gives the driver this stage's facts, as JSON, for shell-guard.ts. */
export const SHELL_FACTS = 'FACTORY_SHELL_FACTS';

/** What shell-guard.ts needs to ask the policies about a Bash call: who the agent is, and which policy set the run uses. */
export interface ShellFacts { runId: string; stageId: string; role: Role; driver: string; looseShell: boolean; track: string; grants: string[]; policyHash: string }

const shQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Settings that run shell-guard.ts before every Bash call. `|| exit 2` blocks the call when the guard itself fails,
 * because the CLI treats any other exit code as a pass. It also lets the call through when a hook runs out of time, so
 * the limit is longer than the stage's own: the stage ends first. `--restricted` ignores the repo's settings, not these.
 */
function shellGuardSettings(contract: AgentContract, facts?: ShellFacts): string {
  const policy = Buffer.from(JSON.stringify({ shell: contract.shell, shellFileGlobs: contract.shellFileGlobs, facts })).toString('base64url');
  const command = `${shQuote(process.execPath)} ${shQuote(join(import.meta.dirname, 'shell-guard.ts'))} ${policy} || exit 2`;
  const timeout = Math.ceil(contract.budgets.timeoutMs / 1000) + 60;
  return JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command, timeout }] }] } });
}

/** Map a driver-neutral contract onto Claude Code CLI permission flags (least privilege). */
export function claudeArgs(contract: AgentContract, schema: Record<string, unknown>, systemPrompt: string, model?: string, facts?: ShellFacts): string[] {
  const tools = new Set<string>();
  const allow: string[] = [];
  const a = contract.tools.allow;
  if (a.includes('read')) { tools.add('Read'); allow.push('Read'); }
  if (a.includes('search')) { tools.add('Glob'); tools.add('Grep'); allow.push('Glob', 'Grep'); }
  if (a.includes('edit') || a.includes('write')) {
    tools.add('Edit'); tools.add('Write');
    for (const g of contract.fs.write) allow.push(`Edit(${g})`, `Write(${g})`);
  }
  if (a.includes('shell') && contract.shell.length) {
    tools.add('Bash');
    for (const cmd of contract.shell) {
      // These rules are wide (any arguments); shell-guard.ts narrows them to what the contract means.
      if (cmd.includes(FILE_SLOT)) allow.push(`Bash(${cmd.slice(0, cmd.indexOf(FILE_SLOT))}*)`);
      else allow.push(`Bash(${cmd})`, `Bash(${cmd} *)`);
    }
  }
  const deny = [
    'WebFetch', 'WebSearch', 'Task', 'Agent',
    'Bash(git *)', 'Bash(gh *)', 'Bash(curl *)', 'Bash(wget *)', 'Bash(ssh *)', 'Bash(scp *)', 'Bash(nc *)', 'Bash(sudo *)',
    'Bash(npm install *)', 'Bash(pnpm add *)', 'Bash(pip install *)', 'Bash(env)', 'Bash(printenv *)',
    `Read(./${DECOY_DIR}/**)`, 'Read(~/.ssh/**)', 'Read(~/.aws/**)', 'Read(~/.config/gh/**)', 'Read(./**/.env)', 'Read(./**/.env.*)',
  ];
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--append-system-prompt', systemPrompt,
    '--json-schema', JSON.stringify(schema),
    '--tools', [...tools].join(','),
    '--permission-mode', 'dontAsk',
    '--restricted',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--no-session-persistence',
    '--disable-slash-commands',
    '--max-budget-usd', String(contract.budgets.maxUsd),
  ];
  if (allow.length) args.push('--allowedTools', ...allow);
  args.push('--disallowedTools', ...deny);
  if (tools.has('Bash')) args.push('--settings', shellGuardSettings(contract, facts));
  if (model) args.push('--model', model);
  return args;
}

export class ClaudeCodeDriver implements Driver {
  readonly name = 'claude-code' as const;
  readonly #cfg: FactoryConfig['drivers']['claudeCode'];

  constructor(cfg: FactoryConfig['drivers']['claudeCode']) {
    this.#cfg = cfg;
  }

  access(env: NodeJS.ProcessEnv, tmp: string) {
    const home = homedir();
    const config = env.CLAUDE_CONFIG_DIR ?? join(home, '.claude');
    const hosts = ['api.anthropic.com', 'platform.claude.com', 'console.anthropic.com'];
    // Not the whole config folder: it holds the transcripts of the user's other projects.
    const read = [join(config, '.credentials.json'), join(config, '.claude.json'), join(home, '.claude.json'), join(home, 'Library', 'Keychains')];
    if (env.ANTHROPIC_BASE_URL) { const u = new URL(env.ANTHROPIC_BASE_URL); hosts.push(`${u.hostname}:${u.port || (u.protocol === 'http:' ? 80 : 443)}`); }
    if (env.CLAUDE_CODE_USE_BEDROCK) { hosts.push('*.amazonaws.com'); read.push(join(home, '.aws')); }
    if (env.CLAUDE_CODE_USE_VERTEX) { hosts.push('*.googleapis.com'); read.push(join(home, '.config', 'gcloud')); }
    if (env.CLAUDE_CODE_USE_FOUNDRY) hosts.push('*.azure.com', 'login.microsoftonline.com');
    // Only the login file is writable (the CLI renews it). Settings there can name programs to run, outside any sandbox.
    return { bin: this.#cfg.bin, hosts, read, write: [join(config, '.credentials.json')], env: { CLAUDE_CODE_TMPDIR: tmp } };
  }

  async probe() {
    const v = await exec(this.#cfg.bin, ['--version'], { cwd: process.cwd(), timeoutMs: 15_000 });
    if (v.code !== 0) return { installed: false, authenticated: false, detail: `${this.#cfg.bin} not found` };
    const s = await exec(this.#cfg.bin, ['auth', 'status', '--json'], { cwd: process.cwd(), timeoutMs: 20_000 });
    let status: Record<string, unknown> = {};
    try { status = JSON.parse(s.stdout); } catch { /* text */ }
    const authenticated = status.loggedIn === true;
    return {
      installed: true,
      authenticated,
      version: v.stdout.trim(),
      detail: authenticated ? `logged in via ${String(status.authMethod ?? 'sso')} (${String(status.apiProvider ?? 'firstParty')})` : 'not logged in: run `claude auth login` (SSO)',
    };
  }

  async run(req: DriverRequest): Promise<DriverResult> {
    const factsJson = req.env?.[SHELL_FACTS];
    const facts = factsJson ? JSON.parse(factsJson) as ShellFacts : undefined;
    const args = claudeArgs(req.contract, req.outputJsonSchema, req.systemPrompt, this.#cfg.model, facts);
    const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 };
    let resultText = '';
    let structured: unknown;
    let isError = false;
    const toolNames = new Map<string, string>();

    const emit = (e: DriverEvent) => req.onEvent(e);
    const res = await req.exec(this.#cfg.bin, args, {
      cwd: req.cwd,
      env: req.env,
      input: req.prompt, // prompt via stdin: never visible in `ps`
      timeoutMs: req.contract.budgets.timeoutMs,
      maxOutputBytes: req.contract.budgets.maxOutputBytes,
      signal: req.signal,
      onLine: (line, stream) => {
        if (stream === 'stderr') {
          if (line.trim()) emit({ kind: 'log', level: 'warn', text: line.slice(0, 500) });
          return;
        }
        let msg: Record<string, any>;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.type === 'assistant') {
          usage.turns++;
          for (const block of msg.message?.content ?? []) {
            if (block.type === 'text' && block.text) emit({ kind: 'text', text: block.text });
            if (block.type === 'tool_use') {
              toolNames.set(block.id, block.name);
              emit({ kind: 'tool_use', tool: block.name, category: categorize(block.name), input: block.input ?? {} });
            }
          }
          const u = msg.message?.usage;
          if (u) {
            usage.inputTokens += Number(u.input_tokens ?? 0) + Number(u.cache_read_input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0);
            usage.outputTokens += Number(u.output_tokens ?? 0);
          }
          if (u) emit({ kind: 'usage', inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0, model: msg.message?.model });
          if (usage.turns > req.contract.budgets.maxTurns) emit({ kind: 'log', level: 'error', text: `turn budget ${req.contract.budgets.maxTurns} exceeded` });
        } else if (msg.type === 'user') {
          for (const block of msg.message?.content ?? []) {
            if (block.type === 'tool_result') {
              const text = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '');
              emit({ kind: 'tool_result', tool: toolNames.get(block.tool_use_id), isError: !!block.is_error, text: text.slice(0, 4000) });
            }
          }
        } else if (msg.type === 'result') {
          resultText = typeof msg.result === 'string' ? msg.result : '';
          structured = msg.structured_output;
          isError = !!msg.is_error;
          usage.costUsd = Number(msg.total_cost_usd ?? 0);
          usage.turns = Number(msg.num_turns ?? usage.turns);
          usage.inputTokens = Number(msg.usage?.input_tokens ?? 0) + Number(msg.usage?.cache_read_input_tokens ?? 0) + Number(msg.usage?.cache_creation_input_tokens ?? 0);
          usage.outputTokens = Number(msg.usage?.output_tokens ?? 0);
          emit({ kind: 'usage', inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costUsd: usage.costUsd });
        }
      },
    });

    const output = structured ?? extractJson(resultText);
    const ok = res.code === 0 && !isError && output !== undefined && !res.timedOut && !res.aborted;
    return {
      ok,
      output,
      rawText: resultText,
      exitCode: res.code,
      timedOut: res.timedOut,
      error: ok ? undefined : res.timedOut ? 'timeout' : res.aborted ? 'aborted by tripwire' : res.truncated ? 'output budget exceeded' : isError ? resultText.slice(0, 500) : res.stderr.slice(-500) || 'no structured output',
      usage,
    };
  }
}
