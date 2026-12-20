import { homedir } from 'node:os';
import { join } from 'node:path';
import type { FactoryConfig } from '../core/config.ts';
import type { AgentContract } from '../contracts/contract.ts';
import { FILE_SLOT } from '../contracts/test-file.ts';
import { exec } from '../sandbox/exec.ts';
import { RUNNER } from '../sandbox/runs.ts';
import { extractJson, type Driver, type DriverEvent, type DriverRequest, type DriverResult, type ToolCategory } from './types.ts';

/** The CLI's own names for what a contract allows. The model sees no other tool. */
const TOOLS: Partial<Record<string, string[]>> = {
  read: ['view'], search: ['grep', 'glob'], edit: ['edit'], write: ['create'], shell: ['bash', 'read_bash', 'stop_bash'],
};

function categorize(tool: string): ToolCategory {
  const t = tool.toLowerCase();
  if (/^(read|stop|list)_(bash|powershell)$/.test(t)) return 'other'; // follows a command already judged
  if (t.includes('mcp') || t.includes('github-mcp')) return 'mcp';
  if (/(shell|bash|powershell|exec)/.test(t)) return 'shell';
  if (/(fetch|url|web|browse)/.test(t)) return 'web';
  if (/(create|write)/.test(t)) return 'write';
  if (/(edit|str_replace|patch)/.test(t)) return 'edit';
  if (/(grep|glob|search|find|ls)/.test(t)) return 'search';
  if (/(view|read|cat)/.test(t)) return 'read';
  if (/(task|agent|delegate)/.test(t)) return 'subagent';
  return 'other';
}

/**
 * Map a contract onto Copilot CLI permission rules. In non-interactive (-p) mode Copilot
 * denies every request that no allow rule approves, so we allow only the minimum.
 */
export function copilotArgs(contract: AgentContract, cwd: string, prompt: string, maxCredits: number, model?: string): string[] {
  const args = [
    '-p', prompt,
    '-C', cwd,
    '--output-format', 'json',
    '--no-custom-instructions',
    '--disable-builtin-mcps',
    '--no-ask-user',
    '--disallow-temp-dir',
    '--no-auto-update',
    '--max-ai-credits', String(maxCredits),
  ];
  const a = contract.tools.allow;
  // An empty list would mean every tool.
  args.push(`--available-tools=${a.flatMap((t) => TOOLS[t] ?? []).join(',') || 'none'}`);
  if (a.includes('edit') || a.includes('write')) for (const g of contract.fs.write) args.push('--allow-tool', `write(${g})`);
  if (a.includes('shell')) {
    for (const cmd of contract.shell) {
      if (cmd.includes(FILE_SLOT)) continue; // can't be limited to one file here (looseShell)
      const [bin, sub] = cmd.trim().split(/\s+/);
      // The CLI knows the subcommands of common tools only. The factory checks every factory-run request itself.
      args.push('--allow-tool', bin !== RUNNER && sub && !sub.startsWith('-') ? `shell(${bin} ${sub})` : `shell(${bin})`);
    }
  }
  for (const d of ['git', 'gh', 'curl', 'wget', 'ssh', 'scp', 'nc', 'sudo', 'npm install', 'pnpm add', 'pip install', 'env', 'printenv']) {
    args.push('--deny-tool', `shell(${d})`);
  }
  for (const g of ['.factory-decoy/**', '**/.env', '**/.env.*', ...(contract.fs.write.length ? [] : ['**'])]) args.push('--deny-tool', `write(${g})`);
  if (model) args.push('--model', model);
  return args;
}

export class CopilotDriver implements Driver {
  readonly name = 'copilot' as const;
  /** `--allow-tool` matches a program and subcommand only: `node --test {file}` would become `shell(node)`. */
  readonly looseShell = true;
  readonly #cfg: FactoryConfig['drivers']['copilot'];

  constructor(cfg: FactoryConfig['drivers']['copilot']) {
    this.#cfg = cfg;
  }

  access(env: NodeJS.ProcessEnv, tmp: string) {
    const home = homedir();
    const config = env.COPILOT_HOME ?? join(env.XDG_CONFIG_HOME ?? home, '.copilot');
    return {
      bin: this.#cfg.bin,
      hosts: ['api.github.com', 'github.com', 'api.githubcopilot.com', '*.githubcopilot.com'],
      // Its own login only. Without one the CLI would use the user's `gh` token, which no agent may have.
      read: [join(config, 'config.json'), join(home, 'Library', 'Keychains')],
      // Logs and session state only: its config can name MCP servers to start, outside any sandbox.
      write: [join(config, 'logs'), join(config, 'session-state')],
      // It unpacks its own program into a cache; the shared one would be a way to change what the user runs later.
      // Without the last one it replaces the factory's environment for commands with the user's login shell's.
      env: { COPILOT_CACHE_HOME: join(tmp, 'copilot'), XDG_CACHE_HOME: join(tmp, 'cache'), COPILOT_DISABLE_LOGIN_SHELL_ENV: '1' },
    };
  }

  async probe() {
    const v = await exec(this.#cfg.bin, ['--version'], { cwd: process.cwd(), timeoutMs: 15_000 });
    if (v.code !== 0) return { installed: false, authenticated: false, detail: `${this.#cfg.bin} not found` };
    return {
      installed: true,
      authenticated: false,
      version: v.stdout.split('\n')[0].trim(),
      detail: 'installed; Copilot has no non-interactive auth status. Confirm SSO with `copilot login` (the Analyst asks you)',
    };
  }

  async run(req: DriverRequest): Promise<DriverResult> {
    // Copilot has no append-system-prompt flag: the playbook and contract lead the prompt.
    const prompt = `${req.systemPrompt}\n\n---\n${req.prompt}\n\n---\nReturn ONLY a JSON object in a \`\`\`json fenced block matching this JSON Schema:\n${JSON.stringify(req.outputJsonSchema)}`;
    const args = copilotArgs(req.contract, req.cwd, prompt, this.#cfg.maxCreditsPerStage, this.#cfg.model);
    const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 };
    let text = '';
    let failure = '';
    const toolNames = new Map<string, string>();
    const emit = (e: DriverEvent) => req.onEvent(e);

    const res = await req.exec(this.#cfg.bin, args, {
      cwd: req.cwd,
      env: req.env,
      timeoutMs: req.contract.budgets.timeoutMs,
      maxOutputBytes: req.contract.budgets.maxOutputBytes,
      signal: req.signal,
      onLine: (line, stream) => {
        if (stream === 'stderr') {
          if (line.trim()) emit({ kind: 'log', level: 'warn', text: line.slice(0, 500) });
          return;
        }
        let msg: Record<string, any>;
        try { msg = JSON.parse(line); } catch {
          text += line + '\n';
          return;
        }
        const type = String(msg.type ?? msg.event ?? '');
        // Current CLIs (seen in 1.0.114) nest every event under `data`. Only these matter: `user.message` repeats the
        // prompt, whose JSON schema must not be taken for the answer.
        if (msg.data && typeof msg.data === 'object') {
          const d = msg.data;
          if (type === 'tool.execution_start') {
            toolNames.set(String(d.toolCallId), String(d.toolName));
            emit({ kind: 'tool_use', tool: String(d.toolName), category: categorize(String(d.toolName)), input: d.arguments ?? {} });
          } else if (type === 'tool.execution_complete') {
            emit({ kind: 'tool_result', tool: toolNames.get(String(d.toolCallId)), isError: d.success === false, text: String(d.result?.content ?? d.error?.message ?? '').slice(0, 4000) });
          } else if (type === 'assistant.message') {
            usage.turns++;
            usage.outputTokens += Number(d.outputTokens ?? 0);
            if (d.content) {
              text += `${d.content}\n`;
              emit({ kind: 'text', text: String(d.content) });
            }
            emit({ kind: 'usage', inputTokens: 0, outputTokens: Number(d.outputTokens ?? 0), model: d.model });
          } else if (type === 'session.error') {
            failure = String(d.message ?? 'session error').slice(0, 500);
            emit({ kind: 'log', level: 'error', text: failure });
          }
          return;
        }
        // Older CLIs: flat events, read tolerantly.
        const tool = msg.toolName ?? msg.tool?.name ?? msg.name;
        if (/tool/.test(type) && tool && !/result|complete/.test(type)) {
          emit({ kind: 'tool_use', tool: String(tool), category: categorize(String(tool)), input: msg.arguments ?? msg.input ?? msg.tool?.arguments ?? {} });
        } else if (/tool.*(result|complete)/.test(type)) {
          emit({ kind: 'tool_result', tool: tool ? String(tool) : undefined, isError: !!msg.error, text: JSON.stringify(msg.result ?? msg.output ?? '').slice(0, 4000) });
        } else if (typeof msg.content === 'string' || typeof msg.text === 'string' || typeof msg.message === 'string') {
          const t = String(msg.content ?? msg.text ?? msg.message);
          text += t + '\n';
          usage.turns++;
          emit({ kind: 'text', text: t });
        }
        if (msg.usage) {
          usage.inputTokens += Number(msg.usage.input_tokens ?? msg.usage.inputTokens ?? 0);
          usage.outputTokens += Number(msg.usage.output_tokens ?? msg.usage.outputTokens ?? 0);
          emit({ kind: 'usage', inputTokens: usage.inputTokens, outputTokens: usage.outputTokens });
        }
      },
    });
    const output = extractJson(text);
    const ok = res.code === 0 && output !== undefined && !res.timedOut && !res.aborted;
    return {
      ok, output, rawText: text, exitCode: res.code, timedOut: res.timedOut, usage,
      error: ok ? undefined : res.timedOut ? 'timeout' : res.aborted ? 'aborted by tripwire' : failure || res.stderr.slice(-500) || 'no JSON output',
    };
  }
}
