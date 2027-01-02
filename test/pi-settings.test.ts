import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { contractFor } from '../src/contracts/roles.ts';
import { piTools } from '../src/drivers/pi-guard.ts';
import { piArgs, piHosts, providerSettings, writeSettings } from '../src/drivers/pi.ts';

const T = { timeout: 10_000 };
const k = (): string => 'k' + randomBytes(8).toString('hex');
const K1 = k(), K2 = k();
const P1 = { baseUrl: 'http://127.0.0.1:11434/v1', models: [{ id: 'm' }] }, P2 = { baseUrl: 'https://other.example.com', apiKey: K2 };
const A1 = { type: 'api_key', key: K1 }, A2 = { type: 'api_key', key: K2 };
function dir(models?: unknown, auth?: unknown): string {
  const d = mkdtempSync(join(tmpdir(), 'lightsoff-pi-settings-'));
  if (models !== undefined) writeFileSync(join(d, 'models.json'), typeof models === 'string' ? models : JSON.stringify(models), { mode: 0o600 });
  if (auth !== undefined) writeFileSync(join(d, 'auth.json'), typeof auth === 'string' ? auth : JSON.stringify(auth), { mode: 0o600 });
  return d;
}
const both = (): string => dir({ providers: { p1: P1, p2: P2 } }, { p1: A1, p2: A2 });
const mode = (p: string): number => statSync(p).mode & 0o777;
const read = (p: string): unknown => JSON.parse(readFileSync(p, 'utf8'));
const problem = (models?: unknown, auth?: unknown, p = 'p'): string | undefined => providerSettings(dir(models, auth), p).problem;

test('providerSettings returns only p1 entries, never p2', T, () => {
  const r = providerSettings(both(), 'p1');
  assert.deepEqual(r.models, P1);
  assert.deepEqual(r.auth, A1);
  assert.ok(!JSON.stringify(r).includes(K2));
});
test('providerSettings treats a missing file as empty', T, () => {
  assert.deepEqual(providerSettings(dir(undefined, { p1: A1 }), 'p1'), { models: undefined, auth: A1, problem: undefined });
  const r = providerSettings(dir({ providers: { p1: { apiKey: K1 } } }), 'p1');
  assert.equal(r.auth, undefined);
  assert.deepEqual(r.models, { apiKey: K1 });
});
test('providerSettings has no entries for unknown or prototype-named providers', T, () => {
  for (const p of ['p3', 'constructor', 'toString', '__proto__']) {
    const r = providerSettings(both(), p);
    assert.equal(r.models, undefined, p);
    assert.equal(r.auth, undefined, p);
  }
});

test('providerSettings: an oauth sign-in is not supported yet', T, () => {
  const key = k();
  const p = problem(undefined, { p: { type: 'oauth', access: key, key } });
  assert.match(p ?? '', /sign.?in|account/i);
  assert.match(p ?? '', /support/i);
  assert.ok(!p?.includes(key));
});
test('providerSettings: missing key is reported', T, () => {
  assert.match(problem({ providers: { p: { baseUrl: 'http://h' } } }, { p: { type: 'api_key' } }) ?? '', /no key/i);
  assert.match(problem() ?? '', /no key/i);
});
test('providerSettings: a command or variable key is reported without the key', T, () => {
  for (const key of ['!' + k(), '$' + k(), 'a${' + k() + '}b']) {
    const p = problem(undefined, { p: { type: 'api_key', key } });
    assert.match(p ?? '', /command|variable/i, key);
    assert.ok(!p?.includes(key));
    assert.match(problem({ providers: { p: { apiKey: key } } }) ?? '', /command|variable/i);
  }
});
test('providerSettings: the auth key counts before the models apiKey', T, () => {
  assert.equal(problem({ providers: { p: { apiKey: '!' + k() } } }, { p: { type: 'api_key', key: k() } }), undefined);
  assert.match(problem({ providers: { p: { apiKey: k() } } }, { p: { type: 'api_key', key: '!' + k() } }) ?? '', /command|variable/i);
  assert.match(problem({ providers: { p: { apiKey: '$' + k() } } }, { p: { type: 'api_key' } }) ?? '', /command|variable/i);
});
test('providerSettings names the file that is not plain JSON', T, () => {
  assert.match(problem('{not json', { p: A1 }) ?? '', /models\.json/);
  assert.match(problem({ providers: {} }, '// c\n{"p":{}}') ?? '', /auth\.json/);
});
test('providerSettings: a plain key gives no problem', T, () => {
  assert.equal(problem(undefined, { p: { type: 'api_key', key: k() } }), undefined);
  assert.equal(problem({ providers: { p: { apiKey: k() } } }), undefined);
});

test('piHosts reads the baseUrl host and port', T, () => {
  assert.deepEqual(piHosts(both(), 'p1'), ['127.0.0.1:11434']);
  assert.deepEqual(piHosts(dir({ providers: { p: { baseUrl: 'https://models.example.com/v1' } } }), 'p'), ['models.example.com:443']);
  assert.deepEqual(piHosts(dir({ providers: { p: { baseUrl: 'http://models.example.com/v1' } } }), 'p'), ['models.example.com:80']);
});
test('piHosts knows the built-in providers', T, () => {
  const d = dir();
  const hosts = ['anthropic', 'openai', 'google', 'openrouter', 'mistral', 'groq', 'xai', 'deepseek'].map((p) => piHosts(d, p).map((h: string) => h.replace(/:443$/, '')));
  assert.deepEqual(hosts, [['api.anthropic.com'], ['api.openai.com'], ['generativelanguage.googleapis.com'], ['openrouter.ai'], ['api.mistral.ai'], ['api.groq.com'], ['api.x.ai'], ['api.deepseek.com']]);
});
test('piHosts gives [] for unknown providers, bad URLs and bad files', T, () => {
  assert.deepEqual(piHosts(dir(), 'other'), []);
  assert.deepEqual(piHosts(dir(), 'constructor'), []);
  assert.deepEqual(piHosts(dir({ providers: { p: { baseUrl: 'not a url' } } }), 'p'), []);
  assert.deepEqual(piHosts(dir('{not json'), 'p'), []);
  assert.deepEqual(piHosts(dir({ providers: { p: { baseUrl: 'ftp://models.example.com/v1' } } }), 'p'), []);
});

test('writeSettings writes a private copy of only this provider', T, () => {
  const real = both();
  const before = [readFileSync(join(real, 'models.json')), readFileSync(join(real, 'auth.json'))];
  const out = join(mkdtempSync(join(tmpdir(), 'lightsoff-pi-out-')), 'a', 'b');
  writeSettings(real, 'p1', out);
  assert.equal(mode(out), 0o700);
  assert.deepEqual(read(join(out, 'models.json')), { providers: { p1: P1 } });
  assert.deepEqual(read(join(out, 'auth.json')), { p1: A1 });
  assert.equal(mode(join(out, 'models.json')), 0o600);
  assert.equal(mode(join(out, 'auth.json')), 0o600);
  assert.deepEqual([readFileSync(join(real, 'models.json')), readFileSync(join(real, 'auth.json'))], before);
});
test('writeSettings writes empty settings into an existing folder for a provider without entries', T, () => {
  const out = mkdtempSync(join(tmpdir(), 'lightsoff-pi-out-'));
  writeSettings(both(), 'constructor', out);
  assert.deepEqual(read(join(out, 'models.json')), { providers: {} });
  assert.deepEqual(read(join(out, 'auth.json')), {});
  assert.equal(mode(out), 0o700);
});
test('writeSettings never writes through a link that is already there', T, () => {
  const real = both(), out = mkdtempSync(join(tmpdir(), 'lightsoff-pi-out-'));
  const before = readFileSync(join(real, 'models.json'));
  symlinkSync(join(real, 'models.json'), join(out, 'models.json'));
  assert.throws(() => writeSettings(real, 'p1', out), /EEXIST/);
  assert.deepEqual(readFileSync(join(real, 'models.json')), before);
});
test('writeSettings knows the real folder in other capitals, where the file system does', T, (t) => {
  const real = both(), other = real.replace('lightsoff-pi', 'LIGHTSOFF-PI');
  if (!existsSync(other)) return t.skip('this file system tells capitals apart');
  assert.throws(() => writeSettings(real, 'p1', other), /Refusing/);
});
test('writeSettings refuses to write over the real settings folder', T, () => {
  const real = both();
  mkdirSync(join(real, 'sub'));
  const link = join(mkdtempSync(join(tmpdir(), 'lightsoff-pi-link-')), 'l');
  symlinkSync(real, link);
  const before = [readFileSync(join(real, 'models.json')), readFileSync(join(real, 'auth.json'))];
  const same: Array<[string, string]> = [[real, real], [real, real + '/'], [real, join(real, '.') + '/./'], [real, real + '/sub/..'], [real, relative(process.cwd(), real)], [real, link], [link, real]];
  for (const [a, d] of same) assert.throws(() => writeSettings(a, 'p1', d), d);
  assert.deepEqual([readFileSync(join(real, 'models.json')), readFileSync(join(real, 'auth.json'))], before);
  assert.deepEqual([mode(join(real, 'models.json')), mode(join(real, 'auth.json'))], [0o600, 0o600]);
  assert.deepEqual(readdirSync(real).sort(), ['auth.json', 'models.json', 'sub']);
});

const repo = { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test', testGlobs: ['test/**'], sourceGlobs: ['src/**'] };
const developer = contractFor('developer', { config: DEFAULT_CONFIG, repo });
const BASE = (m: string, s: string): string[] => ['--mode', 'json', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve', '--offline', '--model', m, '--system-prompt', s];
test('piArgs loads the guard when the contract has Pi tools', T, () => {
  assert.ok(piTools(developer).length > 0);
  const guard = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'drivers', 'pi-guard.ts');
  const args = piArgs(developer, '-be careful now', '--my model');
  assert.deepEqual(args.slice(0, 16), [...BASE('--my model', '-be careful now'), '--no-builtin-tools', '--extension']);
  assert.equal(args.length, 17);
  assert.ok(isAbsolute(args[16]!) && existsSync(args[16]!));
  assert.equal(realpathSync(args[16]!), realpathSync(guard));
});
test('piArgs passes --no-tools when the contract has no Pi tools', T, () => {
  const none = { ...developer, tools: { ...developer.tools, allow: [] } };
  assert.deepEqual(piTools(none), []);
  assert.deepEqual(piArgs(none, 'sys prompt', 'm'), [...BASE('m', 'sys prompt'), '--no-tools']);
});
