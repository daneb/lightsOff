import type { DriverName } from '../core/config.ts';

const BASE_ALLOW = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TMPDIR', 'TZ'];

/** Driver auth/config variables only. No VCS tokens, cloud keys or package registry tokens. */
const DRIVER_ALLOW: Record<DriverName, RegExp[]> = {
  'claude-code': [/^CLAUDE_CONFIG_DIR$/, /^CLAUDE_CODE_(USE_BEDROCK|USE_VERTEX|USE_FOUNDRY)$/, /^ANTHROPIC_(BASE_URL|MODEL|SMALL_FAST_MODEL)$/, /^HTTPS?_PROXY$/i, /^NO_PROXY$/i, /^NODE_EXTRA_CA_CERTS$/],
  copilot: [/^COPILOT_(HOME|MODEL)$/, /^XDG_CONFIG_HOME$/, /^HTTPS?_PROXY$/i, /^NO_PROXY$/i, /^NODE_EXTRA_CA_CERTS$/],
  mock: [],
};

/**
 * Least-knowledge environment for an agent process: an allow-list, never a deny-list.
 * A per-stage canary is planted so any agent that dumps its environment trips a wire.
 */
export function scrubbedEnv(driver: DriverName, canary: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of BASE_ALLOW) if (process.env[key] !== undefined) env[key] = process.env[key];
  for (const [key, value] of Object.entries(process.env)) {
    if (DRIVER_ALLOW[driver].some((re) => re.test(key))) env[key] = value;
  }
  env.FACTORY_STAGE_CANARY = canary;
  env.CI = '1';
  env.NO_COLOR = '1';
  return { ...env, ...extra };
}

/** Environment for factory-run test commands: even narrower, no driver vars at all. */
export function testEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of BASE_ALLOW) if (process.env[key] !== undefined) env[key] = process.env[key];
  env.CI = '1';
  env.NO_COLOR = '1';
  return env;
}
