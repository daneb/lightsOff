import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { namesDriver } from '../src/contracts/driver-name.ts';
import { scrubbedEnv } from '../src/sandbox/env.ts';

const opts = { timeout: 10_000 };

test('config: drivers.pi defaults to { bin: "pi" }', opts, () => {
  assert.deepEqual(DEFAULT_CONFIG.drivers.pi, { bin: 'pi' });
});

test('namesDriver: the word pi on its own names the pi driver in any case', opts, () => {
  assert.equal(namesDriver('pi', 'pi'), true);
  assert.equal(namesDriver('Pi', 'pi'), true);
  assert.equal(namesDriver('PI', 'pi'), true);
  assert.equal(namesDriver('use pi for this', 'pi'), true);
});

test('namesDriver: longer words that contain pi do not name the pi driver', opts, () => {
  assert.equal(namesDriver('pip', 'pi'), false);
  assert.equal(namesDriver('api', 'pi'), false);
  assert.equal(namesDriver('raspberry-pi', 'pi'), false);
  assert.equal(namesDriver('pip install x', 'pi'), false);
  assert.equal(namesDriver('the api', 'pi'), false);
});

test('namesDriver: path- and URL-like tokens containing pi are ignored', opts, () => {
  assert.equal(namesDriver('see src/pi/index.ts', 'pi'), false);
  assert.equal(namesDriver('https://example.com/pi', 'pi'), false);
  assert.equal(namesDriver('C:\\tools\\pi', 'pi'), false);
});

test('namesDriver: results for claude-code, copilot and mock are unchanged', opts, () => {
  assert.equal(namesDriver('use Claude Code', 'claude-code'), true);
  assert.equal(namesDriver('use copilot', 'copilot'), true);
  assert.equal(namesDriver('a mock run', 'mock'), true);
  assert.equal(namesDriver('use pi for this', 'copilot'), false);
  assert.equal(namesDriver('use pi for this', 'claude-code'), false);
  assert.equal(namesDriver('use pi for this', 'mock'), false);
  assert.equal(namesDriver('src/copilot.ts', 'copilot'), false);
});

const PLANTED = [
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY',
  'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'ANTHROPIC_BASE_URL', 'COPILOT_HOME', 'XDG_CONFIG_HOME', 'PI_CODING_AGENT_DIR',
];
let saved: Record<string, string | undefined> = {};
let fakeKey = '';

beforeEach(() => {
  saved = Object.fromEntries(PLANTED.map((k) => [k, process.env[k]]));
  fakeKey = `fake-${randomBytes(8).toString('hex')}`;
  process.env.HTTPS_PROXY = 'http://proxy.local:3128';
  process.env.HTTP_PROXY = 'http://proxy.local:3128';
  process.env.NO_PROXY = 'localhost';
  process.env.NODE_EXTRA_CA_CERTS = '/tmp/ca.pem';
  process.env.ANTHROPIC_API_KEY = fakeKey;
  process.env.OPENAI_API_KEY = fakeKey;
  process.env.GEMINI_API_KEY = fakeKey;
  process.env.OPENROUTER_API_KEY = fakeKey;
  process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:1';
  process.env.COPILOT_HOME = '/tmp/copilot-home';
  process.env.XDG_CONFIG_HOME = '/tmp/xdg';
  process.env.PI_CODING_AGENT_DIR = '/tmp/pi-agent';
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const plantedIn = (env: NodeJS.ProcessEnv) => Object.fromEntries(PLANTED.filter((k) => k in env).map((k) => [k, env[k]]));

test('sandbox env for pi passes only proxy variables and NODE_EXTRA_CA_CERTS', opts, () => {
  const env = scrubbedEnv('pi', 'canary-1');
  assert.deepEqual(plantedIn(env), {
    HTTPS_PROXY: 'http://proxy.local:3128',
    HTTP_PROXY: 'http://proxy.local:3128',
    NO_PROXY: 'localhost',
    NODE_EXTRA_CA_CERTS: '/tmp/ca.pem',
  });
});

test('sandbox env for pi never contains a provider key value', opts, () => {
  const env = scrubbedEnv('pi', 'canary-2');
  assert.equal(Object.values(env).includes(fakeKey), false);
  assert.equal(env.FACTORY_STAGE_CANARY, 'canary-2');
});

test('sandbox env for copilot is unchanged by the pi driver', opts, () => {
  const env = scrubbedEnv('copilot', 'canary-3');
  assert.deepEqual(plantedIn(env), {
    HTTPS_PROXY: 'http://proxy.local:3128',
    HTTP_PROXY: 'http://proxy.local:3128',
    NO_PROXY: 'localhost',
    NODE_EXTRA_CA_CERTS: '/tmp/ca.pem',
    COPILOT_HOME: '/tmp/copilot-home',
    XDG_CONFIG_HOME: '/tmp/xdg',
  });
});

test('sandbox env for mock still passes no driver variables', opts, () => {
  const env = scrubbedEnv('mock', 'canary-4');
  assert.deepEqual(plantedIn(env), {});
});
