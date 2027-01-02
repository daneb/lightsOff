/**
 * A Pi extension that offers Pi's tools again behind the stage's contract. Pi has no permissions of its own, so the Pi
 * driver turns off Pi's built-in tools and loads this file instead: every call is checked against the contract before it
 * runs, shell lines are judged by shell-guard.ts, and search results leave out what the contract hides.
 * It imports only types from lightsOff so that it loads quickly inside Pi.
 */
import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve } from 'node:path';
import type { AgentContract } from '../contracts/contract.ts';
import type { ShellFacts } from './claude-code.ts';

export const GUARD_CONFIG = 'FACTORY_PI_GUARD';

export interface GuardConfig { contract: Pick<AgentContract, 'tools' | 'fs' | 'shell' | 'shellFileGlobs'>; facts?: ShellFacts }

export const PI_TOOLS: Record<AgentContract['tools']['allow'][number], string[]> = {
  read: ['read'], search: ['grep', 'find', 'ls'], edit: ['edit'], write: ['write'], shell: ['bash'],
};

const SEARCH = ['grep', 'find', 'ls'];
const NO = 'Not in your contract.';

/** Takes any tool names, so contracts may also list tools Pi doesn't have (they give nothing). */
export function piTools(contract: { tools: { allow: readonly string[]; deny?: string[] } }): string[] {
  return contract.tools.allow.flatMap((t) => (Object.hasOwn(PI_TOOLS, t) ? PI_TOOLS[t as keyof typeof PI_TOOLS] : []));
}

/** Where a path really is, following symlinks (for a new file: in its closest existing folder); undefined when it leads nowhere. */
function real(abs: string): string | undefined {
  try { return realpathSync.native(abs); } catch { /* missing, dangling or looping */ }
  try { lstatSync(abs); return undefined; } catch { /* does not exist at all */ }
  const parent = dirname(abs);
  if (parent === abs) return undefined;
  const dir = real(parent);
  return dir === undefined ? undefined : join(dir, basename(abs));
}

const denies = (config: GuardConfig, kind: string) => config.contract.tools.deny.filter((d) => d.startsWith(kind)).map((d) => d.slice(kind.length));
const matchesAny = (rel: string, globs: string[]) => globs.some((g) => matchesGlob(rel, g));
/** A `*` in a glob skips names that start with a dot. A rule that forbids must not, so here those dots count as letters. */
const undot = (s: string) => s.replace(/(^|[/{,])\./g, '$1\u0001');
const deniedBy = (rel: string, globs: string[]) => matchesAny(undot(rel), globs.map(undot));

/** The path relative to the real cwd, or a refusal when it is outside the repository or `read:`-denied. */
function judge(abs: string, config: GuardConfig, cwd: string): { rel?: string; reason?: string } {
  const root = realpathSync.native(cwd);
  const where = real(abs);
  const rel = where === undefined ? '..' : relative(root, where) || '.';
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return { reason: 'Outside the repository.' };
  const hidden = denies(config, 'read:');
  if (deniedBy(rel, hidden) || deniedBy(`${rel}/x`, hidden)) return { reason: NO };
  return { rel };
}

function shellRefusal(command: unknown, config: GuardConfig, cwd: string): string | undefined {
  const { shell, shellFileGlobs } = config.contract;
  const policy = Buffer.from(JSON.stringify({ shell, shellFileGlobs, facts: config.facts })).toString('base64url');
  const run = spawnSync(process.execPath, [join(import.meta.dirname, 'shell-guard.ts'), policy], {
    cwd, input: JSON.stringify({ tool_input: { command } }), timeout: 30_000, encoding: 'utf8',
  });
  return run.status === 0 ? undefined : run.stderr?.trim() || 'The shell guard failed.';
}

export function refusal(tool: string, input: unknown, config: GuardConfig, cwd: string): string | undefined {
  if (!piTools(config.contract).includes(tool)) return `${NO} Allowed tools: ${piTools(config.contract).join(', ') || 'none'}.`;
  const args = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  if (tool === 'bash') return shellRefusal(args.command, config, cwd);
  const path = args.path === undefined && SEARCH.includes(tool) ? '.' : args.path;
  if (typeof path !== 'string' || /^(~|@|file:)/i.test(path) || /[\0]|[^\S ]/u.test(path)) return 'Use a plain path relative to the repository.';
  const { rel, reason } = judge(resolve(cwd, path), config, cwd);
  if (reason) return reason;
  // Pi would try other spellings of a name that doesn't exist, and nobody would have checked those.
  if (tool !== 'write' && !exists(resolve(cwd, path))) return 'No such file.';
  if (tool !== 'edit' && tool !== 'write') return undefined;
  const { write } = config.contract.fs;
  if (matchesAny(rel!, write) && !deniedBy(rel!, denies(config, 'write:'))) return undefined;
  return `${NO} You may change only: ${write.join(', ')}`;
}

const exists = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };
const isFile = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };

export function visible(tool: string, text: string, base: string, config: GuardConfig, cwd: string): string {
  const start = resolve(cwd, base);
  const dir = isFile(start) ? dirname(start) : start;
  const hidden = (p: string) => judge(p, config, cwd).reason !== undefined;
  const at = (p: string) => (isAbsolute(p) ? p : `${dir}/${p}`);
  const keep = (line: string) => {
    if (!line) return true;
    if (tool !== 'grep') return !hidden(resolve(dir, line.replace(/\/$/, '')));
    const split = /[:-]\d+[:-]/g;
    for (let m = split.exec(line); m; split.lastIndex = m.index + 1, m = split.exec(line)) {
      const path = line.slice(0, m.index);
      if (path && exists(at(path)) && hidden(at(path))) return false;
    }
    return true;
  };
  return text.split('\n').filter(keep).join('\n');
}

type Part = { type: string; text?: string };

/** The extension: registers each tool the contract allows, wrapped by `refusal` and, for searches, `visible`. */
export default async function guard(pi: { registerTool(def: unknown): void }, _api?: unknown, sdk?: Record<string, (cwd: string) => any>): Promise<void> {
  const config = JSON.parse(process.env[GUARD_CONFIG] ?? '') as GuardConfig;
  const pkg = '@earendil-works/pi-coding-agent';
  const tools: Record<string, (cwd: string) => any> = sdk ?? await import(pkg);
  const cwd = process.cwd();
  for (const name of piTools(config.contract)) {
    const def = tools[`create${name[0].toUpperCase()}${name.slice(1)}ToolDefinition`](cwd);
    const execute = async (id: unknown, input: Record<string, unknown>, ...rest: unknown[]) => {
      const reason = refusal(name, input, config, cwd);
      if (reason) throw new Error(reason);
      const result = await def.execute(id, input, ...rest);
      if (!SEARCH.includes(name)) return result;
      const base = typeof input.path === 'string' ? input.path : '.';
      return { content: (result.content as Part[]).map((p) => (p.type === 'text' ? { ...p, text: visible(name, p.text ?? '', base, config, cwd) } : p)) };
    };
    pi.registerTool({ ...def, executionMode: 'sequential', execute });
  }
}
