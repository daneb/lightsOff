import { resolve } from 'node:path';
import type { DriverName } from '../core/config.ts';
import type { RepoSpec } from '../contracts/schemas.ts';

const BASE_ALLOW = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TMPDIR', 'TZ'];
/** Toolchain locations (paths only, never tokens), so non-default Rust installs keep working. */
const TOOLCHAIN_ALLOW = ['CARGO_HOME', 'RUSTUP_HOME', 'RUSTUP_TOOLCHAIN'];

/** Driver auth/config variables only. No VCS tokens, cloud keys or package registry tokens. */
const DRIVER_ALLOW: Record<DriverName, RegExp[]> = {
  'claude-code': [/^CLAUDE_CONFIG_DIR$/, /^CLAUDE_CODE_(USE_BEDROCK|USE_VERTEX|USE_FOUNDRY)$/, /^ANTHROPIC_(BASE_URL|MODEL|SMALL_FAST_MODEL)$/, /^HTTPS?_PROXY$/i, /^NO_PROXY$/i, /^NODE_EXTRA_CA_CERTS$/],
  copilot: [/^COPILOT_(HOME|MODEL)$/, /^XDG_CONFIG_HOME$/, /^HTTPS?_PROXY$/i, /^NO_PROXY$/i, /^NODE_EXTRA_CA_CERTS$/],
  mock: [],
  /** Provider keys reach Pi only through its private per-run auth.json, never through the environment. */
  pi: [/^HTTPS?_PROXY$/i, /^NO_PROXY$/i, /^NODE_EXTRA_CA_CERTS$/],
};

/**
 * Least-knowledge environment for an agent process: an allow-list, never a deny-list.
 * A per-stage canary is planted so any agent that dumps its environment trips a wire.
 */
export function scrubbedEnv(driver: DriverName, canary: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [...BASE_ALLOW, ...TOOLCHAIN_ALLOW]) if (process.env[key] !== undefined) env[key] = process.env[key];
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
  for (const key of [...BASE_ALLOW, ...TOOLCHAIN_ALLOW]) if (process.env[key] !== undefined) env[key] = process.env[key];
  env.CI = '1';
  env.NO_COLOR = '1';
  return env;
}

const usesCargo = (repo: Pick<RepoSpec, 'testCommand' | 'installCommand'>) => [repo.testCommand, repo.installCommand].some((c) => c?.trim().startsWith('cargo '));

/** The Rust build folder of a worktree: next to it, out of its agent's reach, and deleted with it by `removeWorktree`. */
export const buildFolder = (dir: string) => `${resolve(dir)}.build`;

/**
 * Environment for the factory's own install and test runs in the worktree `dir`. Each worktree has its own Rust build
 * folder: Cargo tells old builds from new by file times, not by folder, so with a shared one a run can test another's code.
 */
export function repoTestEnv(dir: string, repo: Pick<RepoSpec, 'testCommand' | 'installCommand'>): NodeJS.ProcessEnv {
  const env = testEnv();
  if (usesCargo(repo)) env.CARGO_TARGET_DIR = buildFolder(dir);
  return env;
}
