// Pi driver helpers: read one provider's settings, work out its hosts, write a private copy, build argv.
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AgentContract } from '../contracts/contract.ts';
import { piTools } from './pi-guard.ts';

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
  const rel = relative(real, target);
  const outside = rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
  if (!outside) throw new Error('Refusing to write Pi settings into the real settings folder.');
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
