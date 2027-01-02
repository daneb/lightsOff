// Pi driver: read one provider's settings, work out its hosts, write a private copy, build argv, run Pi.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AgentContract } from '../contracts/contract.ts';
import type { FactoryConfig } from '../core/config.ts';
import { exec } from '../sandbox/exec.ts';
import { SHELL_FACTS } from './claude-code.ts';
import { GUARD_CONFIG, PI_TOOLS, piTools, type GuardConfig } from './pi-guard.ts';
import { extractJson, type Driver, type DriverRequest, type DriverResult, type ToolCategory } from './types.ts';

type Entry = Record<string, any>;
type Json = { value?: unknown; bad?: string };

const BUILTIN: Readonly<Record<string, string>> = Object.freeze({
  anthropic: 'api.anthropic.com', openai: 'api.openai.com', google: 'generativelanguage.googleapis.com',
  openrouter: 'openrouter.ai', mistral: 'api.mistral.ai', groq: 'api.groq.com', xai: 'api.x.ai', deepseek: 'api.deepseek.com',
});

function readJson(file: string): Json {
  try {
    return { value: JSON.parse(readFileSync(file, 'utf8')) };
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? {} : { bad: basename(file) };
  }
}

function own(obj: unknown, key: string): Entry | undefined {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj) || !Object.hasOwn(obj, key)) return undefined;
  const v = (obj as Entry)[key];
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
}

function keyProblem(auth: Entry | undefined, models: Entry | undefined): string | undefined {
  if (auth && auth.type !== 'api_key') return 'The auth entry is a sign-in with an account, which is not supported yet.';
  const key = auth?.key ?? models?.apiKey;
  if (typeof key !== 'string' || key === '') return 'There is no key for this provider.';
  if (/^!|\$/.test(key)) return 'The key is a command or a variable, which the sandbox cannot read.';
  return undefined;
}

export function providerSettings(agentDir: string, provider: string): { models?: Entry; auth?: Entry; problem?: string } {
  try {
    const m = readJson(join(agentDir, 'models.json')), a = readJson(join(agentDir, 'auth.json'));
    const models = own(own(m.value, 'providers'), provider), auth = own(a.value, provider);
    const bad = m.bad ?? a.bad;
    const problem = bad ? `${bad} is not plain JSON.` : keyProblem(auth, models);
    return { models, auth, problem };
  } catch {
    return { models: undefined, auth: undefined, problem: 'The Pi settings could not be read.' };
  }
}

export function piHosts(agentDir: string, provider: string): string[] {
  const baseUrl = providerSettings(agentDir, provider).models?.baseUrl;
  if (typeof baseUrl === 'string') {
    if (!URL.canParse(baseUrl)) return [];
    const url = new URL(baseUrl);
    if (!/^https?:$/.test(url.protocol)) return [];
    return [`${url.hostname}:${url.port || (url.protocol === 'https:' ? 443 : 80)}`];
  }
  return Object.hasOwn(BUILTIN, provider) ? [`${BUILTIN[provider]}:443`] : [];
}

function realTarget(path: string): string {
  const abs = resolve(path);
  if (existsSync(abs)) return realpathSync.native(abs); // native: the spelling on disk, so other capitals are no way around
  const parent = dirname(abs);
  return parent === abs ? abs : join(realTarget(parent), basename(abs));
}

export function writeSettings(agentDir: string, provider: string, dir: string): void {
  const real = realpathSync.native(resolve(agentDir)), target = realTarget(dir);
  const within = (path: string, folder: string): boolean => {
    const rel = relative(folder, path);
    return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  };
  if (within(target, real)) throw new Error('Refusing to write Pi settings into the real settings folder.');
  // A run deletes this folder when it ends, and the real settings would go with it.
  if (within(real, target)) throw new Error('Refusing to write Pi settings into a folder that holds the real settings folder.');
  const { models, auth } = providerSettings(agentDir, provider);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  // `wx` fails on anything already there, such as a link that would take the key elsewhere.
  const write = (name: string, value: unknown): void => writeFileSync(join(dir, name), JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
  write('models.json', { providers: models ? Object.fromEntries([[provider, models]]) : {} });
  write('auth.json', auth ? Object.fromEntries([[provider, auth]]) : {});
}

export function piArgs(contract: Pick<AgentContract, 'tools'>, systemPrompt: string, model: string): string[] {
  const base = ['--mode', 'json', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes',
    '--no-context-files', '--no-approve', '--offline', '--model', model, '--system-prompt', systemPrompt];
  const tools = piTools(contract).length > 0 ? ['--no-builtin-tools', '--extension', join(import.meta.dirname, 'pi-guard.ts')] : ['--no-tools'];
  return [...base, ...tools];
}

// Pi repeats a model's answer as one `message_update` line for every few letters, about 300 bytes for each token. Those lines
// don't count towards the output budget, or a long file would use it up; the whole stream stops at this many times the budget.
const PROGRESS = '{"type":"message_update"';
const STREAM_FACTOR = 20;

function parseModel(model?: string): { provider: string; model: string } | { problem: string } {
  const i = model?.indexOf('/') ?? -1;
  if (!model || i <= 0 || i === model.length - 1) return { problem: 'Set drivers.pi.model to provider/model.' };
  return { provider: model.slice(0, i), model };
}

const textOf = (content: unknown): string => Array.isArray(content)
  ? content.filter((p) => p?.type === 'text').map((p) => String(p.text)).join('\n')
  : typeof content === 'string' ? content : '';

function category(tool: string): ToolCategory {
  return (Object.keys(PI_TOOLS) as ToolCategory[]).find((k) => PI_TOOLS[k as keyof typeof PI_TOOLS].includes(tool)) ?? 'other';
}

export class PiDriver implements Driver {
  readonly name = 'pi' as const;
  readonly #bin: string;
  readonly #model?: string;
  readonly #agentDir: string;
  readonly #provider: string;

  constructor(cfg: FactoryConfig['drivers']['pi']) {
    this.#bin = cfg.bin;
    this.#model = cfg.model;
    this.#agentDir = cfg.agentDir ?? join(homedir(), '.pi', 'agent');
    const m = parseModel(cfg.model);
    this.#provider = 'provider' in m ? m.provider : '';
  }

  access(_env: NodeJS.ProcessEnv, tmp: string) {
    return { bin: this.#bin, hosts: piHosts(this.#agentDir, this.#provider), read: [], write: [], env: { PI_CODING_AGENT_DIR: join(tmp, 'pi') } };
  }

  /** Reads the settings only: no model request. */
  async probe() {
    const v = await exec(this.#bin, ['--version'], { cwd: process.cwd(), timeoutMs: 15_000 });
    if (v.code !== 0) return { installed: false, authenticated: false, detail: `${this.#bin} not found` };
    const version = v.stdout.split('\n')[0].trim();
    const m = parseModel(this.#model);
    const problem = 'problem' in m ? m.problem : providerSettings(this.#agentDir, m.provider).problem;
    return problem
      ? { installed: true, authenticated: false, version, detail: `installed; ${problem}` }
      : { installed: true, authenticated: true, version, detail: 'installed; model and provider settings found' };
  }

  async run(req: DriverRequest): Promise<DriverResult> {
    const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 };
    const fail = (error: string): DriverResult => ({ ok: false, rawText: '', error, usage });
    const m = parseModel(this.#model);
    const problem = 'problem' in m ? m.problem : providerSettings(this.#agentDir, m.provider).problem;
    if (problem || 'problem' in m) return fail(problem ?? '');
    const given = req.env.PI_CODING_AGENT_DIR;
    const dir = given ?? mkdtempSync(join(tmpdir(), 'lightsoff-pi-'));
    try {
      writeSettings(this.#agentDir, m.provider, dir);
    } catch (err) {
      if (!given) rmSync(dir, { recursive: true, force: true }); // never delete a folder we didn't make and couldn't fill
      return fail((err as Error).message);
    }
    const ctl = new AbortController();
    const stop = () => ctl.abort();
    try {
      if (req.signal.aborted) stop(); else req.signal.addEventListener('abort', stop, { once: true });
      const { tools, fs, shell, shellFileGlobs } = req.contract, { budgets } = req.contract;
      const factsJson = req.env[SHELL_FACTS];
      const guard: GuardConfig = { contract: { tools, fs, shell, shellFileGlobs }, ...(factsJson ? { facts: JSON.parse(factsJson) } : {}) };
      const prompt = `${req.prompt}\n\n---\nReturn ONLY a JSON object in a \`\`\`json fenced block matching this JSON Schema:\n${JSON.stringify(req.outputJsonSchema)}`;
      let rawText = '', limit = '', bytes = 0;
      let last: { text: string; stopReason?: string; errorMessage?: string } = { text: '' };
      const res = await req.exec(this.#bin, piArgs(req.contract, req.systemPrompt, m.model), {
        cwd: req.cwd, env: { ...req.env, PI_CODING_AGENT_DIR: dir, [GUARD_CONFIG]: JSON.stringify(guard) }, input: prompt,
        timeoutMs: budgets.timeoutMs, maxOutputBytes: STREAM_FACTOR * budgets.maxOutputBytes, signal: ctl.signal,
        onLine: (line, stream) => {
          if (!line.startsWith(PROGRESS)) bytes += Buffer.byteLength(line) + 1;
          if (!limit && bytes > budgets.maxOutputBytes) { limit = 'output budget exceeded'; stop(); }
          if (stream === 'stderr') {
            if (line.trim()) req.onEvent({ kind: 'log', level: 'warn', text: line.slice(0, 500) });
            return;
          }
          let e: Record<string, any>;
          try { e = JSON.parse(line); } catch { return; }
          if (e?.type === 'tool_execution_start') {
            req.onEvent({ kind: 'tool_use', tool: String(e.toolName), category: category(String(e.toolName)), input: e.args ?? {} });
          } else if (e?.type === 'tool_execution_end') {
            req.onEvent({ kind: 'tool_result', tool: String(e.toolName), isError: e.isError === true, text: textOf(e.result?.content).slice(0, 4000) });
          } else if (e?.type === 'message_end' && e.message?.role === 'assistant') {
            const msg = e.message, u = msg.usage ?? {};
            const input = Number(u.input ?? 0) + Number(u.cacheRead ?? 0) + Number(u.cacheWrite ?? 0), output = Number(u.output ?? 0), cost = Number(u.cost?.total ?? 0);
            Object.assign(usage, { turns: usage.turns + 1, inputTokens: usage.inputTokens + input, outputTokens: usage.outputTokens + output, costUsd: usage.costUsd + cost });
            last = { text: textOf(msg.content), stopReason: msg.stopReason, errorMessage: msg.errorMessage };
            if (last.text) { rawText += `${last.text}\n`; req.onEvent({ kind: 'text', text: last.text }); }
            req.onEvent({ kind: 'usage', inputTokens: input, outputTokens: output, costUsd: cost, model: msg.model });
            if (!limit && usage.costUsd > budgets.maxUsd) limit = `cost over budgets.maxUsd ($${budgets.maxUsd})`;
            if (!limit && usage.turns >= 3 * budgets.maxTurns) limit = `turns reached 3 x budgets.maxTurns (${budgets.maxTurns})`;
            if (limit) stop();
          }
        },
      });
      const output = extractJson(last.text);
      const stopped = last.stopReason === 'error' || last.stopReason === 'aborted';
      const ok = res.code === 0 && output !== undefined && !limit && !stopped && !res.timedOut && !res.aborted && !res.truncated;
      const error = ok ? undefined : limit || (stopped ? last.errorMessage ?? `stopReason ${last.stopReason}` : '')
        || (res.timedOut ? 'timeout' : res.aborted ? 'aborted' : res.truncated ? 'output budget exceeded' : res.stderr.slice(-500) || 'no JSON output');
      return { ok, output, rawText, exitCode: res.code, timedOut: res.timedOut, usage, error };
    } finally {
      req.signal.removeEventListener('abort', stop);
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
