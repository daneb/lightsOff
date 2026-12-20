import type { DriverName } from '../core/config.ts';
import type { IssuedContract } from '../contracts/contract.ts';
import type { OutputKind } from '../contracts/schemas.ts';

/** Driver-neutral event stream. Every adapter normalizes its CLI output into these. */
export type DriverEvent =
  | { kind: 'text'; text: string }
  | { kind: 'tool_use'; tool: string; category: ToolCategory; input: Record<string, unknown> }
  | { kind: 'tool_result'; tool?: string; isError: boolean; text: string }
  | { kind: 'usage'; inputTokens: number; outputTokens: number; costUsd?: number; model?: string }
  | { kind: 'log'; level: 'info' | 'warn' | 'error'; text: string };

/** `answer` is the tool some CLIs use to return the final output; it does nothing else. */
export type ToolCategory = 'read' | 'search' | 'edit' | 'write' | 'shell' | 'web' | 'mcp' | 'subagent' | 'answer' | 'other';

export interface DriverRequest {
  contract: IssuedContract;
  systemPrompt: string;
  /** The least-knowledge context, already rendered. */
  prompt: string;
  outputKind: OutputKind;
  outputJsonSchema: Record<string, unknown>;
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  onEvent: (event: DriverEvent) => void;
  /** Free-form inputs for the mock driver's deterministic simulation. */
  hints?: Record<string, unknown>;
}

export interface DriverResult {
  ok: boolean;
  output?: unknown;
  rawText: string;
  error?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  usage: { inputTokens: number; outputTokens: number; costUsd: number; turns: number };
}

export interface Driver {
  readonly name: DriverName;
  /** True when the CLI can't limit the arguments of an allowed command. Its agents aren't offered `testFileCommand`, and the tripwire halts them on a bad argument. */
  readonly looseShell?: boolean;
  /** Is the CLI installed and logged in (SSO)? Used by Analyst probes. */
  probe(): Promise<{ installed: boolean; authenticated: boolean; version?: string; detail: string }>;
  run(req: DriverRequest): Promise<DriverResult>;
}

/** Extract the last JSON object from free text (fenced ```json blocks first). */
export function extractJson(text: string): unknown {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]);
  for (const candidate of [...fenced.reverse(), text]) {
    const trimmed = candidate.trim();
    try {
      return JSON.parse(trimmed);
    } catch {
      const start = trimmed.indexOf('{');
      const end = trimmed.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          return JSON.parse(trimmed.slice(start, end + 1));
        } catch {
          /* next */
        }
      }
    }
  }
  return undefined;
}
