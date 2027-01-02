import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type DriverName = 'claude-code' | 'copilot' | 'mock' | 'pi';
export type Track = 'XS' | 'S' | 'M' | 'L' | 'XL';

/** Sane defaults. Override any of them in factory.config.json at the repo root. */
export interface FactoryConfig {
  home: string;
  server: { host: string; port: number };
  drivers: {
    /** "manifest" = use the driver the Analyst verified during setup. */
    default: DriverName | 'manifest';
    perRole: Partial<Record<string, DriverName>>;
    claudeCode: { bin: string; model?: string; maxUsdPerStage: number };
    copilot: { bin: string; model?: string; maxCreditsPerStage: number };
    /** model is 'provider/model' as Pi names it; agentDir is Pi's settings folder (default ~/.pi/agent), only ever read. */
    pi: { bin: string; model?: string; agentDir?: string };
  };
  /** testRunTimeoutMs caps each run of the repo's test or lint command by the factory (red, control, green, lint). */
  budgets: { maxChangedLines: number; maxFiles: number; stageTimeoutMs: number; testRunTimeoutMs: number; maxOutputBytes: number };
  pipeline: {
    maxParallelSlices: number;
    maxReviewLoops: number;
    /** Tracks at or above this need a human to approve the plan before dispatch. */
    planApprovalFrom: Track;
    /** Always ask a human before anything leaves the machine (push / PR). */
    prApproval: boolean;
    /** Tracks at or above this (and at least M, where the architect runs) need a human to approve the design. */
    designApprovalFrom: Track;
  };
  integration: { push: boolean; openPr: 'none' | 'draft' | 'ready'; branchPrefix: string };
  protectedPaths: string[];
  /** Per-repo globs whose changes raise sizing and always need plan approval. Not enforced at runtime. */
  criticalPaths: Record<string, string[]>;
  /**
   * Issue-driven work whose change is low risk merges itself once CI passes (src/safety/merge-policy.ts).
   * `repos[repoId] = false` turns that off for a repo. The factory's own repo never auto-merges.
   */
  autoMerge: { repos: Record<string, boolean>; ciTimeoutMs: number; noChecksGraceMs: number };
  /** Follow-ups from runs that reach integration are filed as GitHub issues; `fileFollowUps[repoId] = false` opts a repo out. */
  issues: { fileFollowUps: Record<string, boolean> };
  /**
   * Starts labelled issues on its own. Off unless `repos[repoId] = true`. No new issue starts once `maxUsdPerDay` was
   * spent in the last 24 hours, while `maxWaiting` pull requests or questions wait for a person, or after
   * `maxFailuresInARow` failed issues in a row. `pollMs` is how often it looks.
   */
  picker: { repos: Record<string, boolean>; label: string; maxUsdPerDay: number; maxWaiting: number; maxFailuresInARow: number; pollMs: number };
  telemetry: { otlpEndpoint?: string; serviceName: string };
  /**
   * `os` (default): repo commands and agent CLIs run in the OS sandbox (src/sandbox/sandbox.ts), and nothing runs if
   * there is none. `none`: no sandbox; code under test runs as you. Extra hosts and paths widen it for every repo.
   */
  sandbox: {
    mode: 'os' | 'none';
    /** More package registries the install command may reach. */
    installHosts: string[];
    /** More hosts a driver's CLI may reach, e.g. a company model gateway. */
    driverHosts: Partial<Record<DriverName, string[]>>;
    /** More folders sandboxed commands may read, e.g. a toolchain in an unusual place. */
    readPaths: string[];
  };
}

export const DEFAULT_CONFIG: FactoryConfig = {
  home: '.factory',
  server: { host: '127.0.0.1', port: 7431 },
  drivers: {
    default: 'manifest',
    perRole: {},
    claudeCode: { bin: 'claude', maxUsdPerStage: 2 },
    copilot: { bin: 'copilot', maxCreditsPerStage: 30 },
    pi: { bin: 'pi' },
  },
  budgets: { maxChangedLines: 200, maxFiles: 8, stageTimeoutMs: 15 * 60_000, testRunTimeoutMs: 5 * 60_000, maxOutputBytes: 2_000_000 },
  pipeline: { maxParallelSlices: 2, maxReviewLoops: 2, planApprovalFrom: 'M', prApproval: true, designApprovalFrom: 'L' },
  integration: { push: false, openPr: 'draft', branchPrefix: 'factory/' },
  protectedPaths: [
    '.git/**',
    '.github/workflows/**',
    '.gitlab-ci.yml',
    '**/.env',
    '**/.env.*',
    '**/*.pem',
    '**/*.key',
    '**/id_rsa*',
    '.npmrc',
    '.factory-decoy/**',
  ],
  criticalPaths: {},
  autoMerge: { repos: {}, ciTimeoutMs: 30 * 60_000, noChecksGraceMs: 3 * 60_000 },
  issues: { fileFollowUps: {} },
  picker: { repos: {}, label: 'ready', maxUsdPerDay: 20, maxWaiting: 3, maxFailuresInARow: 2, pollMs: 300_000 },
  telemetry: { serviceName: 'lightsoff' },
  sandbox: { mode: 'os', installHosts: [], driverHosts: {}, readPaths: [] },
};

function merge<T>(base: T, override: unknown): T {
  if (!override || typeof override !== 'object' || Array.isArray(override)) return (override ?? base) as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
    const b = (base as Record<string, unknown>)[k];
    out[k] = b && typeof b === 'object' && !Array.isArray(b) ? merge(b, v) : v;
  }
  return out as T;
}

export function loadConfig(root = process.cwd(), overrides: Partial<FactoryConfig> = {}): FactoryConfig {
  const file = resolve(root, 'factory.config.json');
  const fromFile = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const cfg = merge(merge(DEFAULT_CONFIG, fromFile), overrides);
  // Older configs say 'worktree' or 'docker'. Neither ever sandboxed anything, so both now mean the default.
  if ((cfg.sandbox.mode as string) !== 'none') cfg.sandbox.mode = 'os';
  cfg.home = resolve(root, process.env.FACTORY_HOME ?? cfg.home);
  const port = process.env.FACTORY_PORT ?? process.env.PORT;
  if (port) cfg.server.port = Number(port);
  return cfg;
}

/** Paths no agent may change in a repo: the factory-wide list plus the repo's own (from setup). */
export function protectedPathsFor(config: Pick<FactoryConfig, 'protectedPaths'>, repo?: { protectedPaths?: string[] }): string[] {
  return [...new Set([...config.protectedPaths, ...(repo?.protectedPaths ?? [])])];
}

/** Critical path globs configured for a repo, or [] if none. */
export function criticalPathsFor(config: Pick<FactoryConfig, 'criticalPaths'>, repoId: string): string[] {
  const paths = config.criticalPaths ?? {};
  return Object.hasOwn(paths, repoId) ? paths[repoId] : [];
}

export const TRACK_ORDER: Track[] = ['XS', 'S', 'M', 'L', 'XL'];
export const trackAtLeast = (t: Track, min: Track) => TRACK_ORDER.indexOf(t) >= TRACK_ORDER.indexOf(min);
