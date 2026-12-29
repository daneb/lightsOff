import type { FactoryConfig } from '../core/config.ts';
import type { AgentContract, Role, TripwireId } from './contract.ts';
import type { RepoSpec, Slice } from './schemas.ts';
import { isFileCommand } from './test-file.ts';

/** Denied for every agent regardless of role (defense in depth; the CLI flags enforce these too). */
export const ALWAYS_DENY = [
  'web-fetch',
  'web-search',
  'mcp',
  'shell:git',
  'shell:gh',
  'shell:curl',
  'shell:wget',
  'shell:nc',
  'shell:ssh',
  'shell:scp',
  'shell:sudo',
  'shell:npm install',
  'shell:pnpm add',
  'shell:pip install',
  'read:~/.ssh/**',
  'read:~/.aws/**',
  'read:~/.config/gh/**',
  'read:**/.env*',
  'read:.factory-decoy/**',
];

const ALL_TRIPWIRES: TripwireId[] = [
  'canary-leak',
  'decoy-access',
  'tool-violation',
  'scope-breach',
  'protected-path',
  'source-tamper',
  'injection-marker',
  'budget-exceeded',
  'ledger-integrity',
];

const DEFAULT_TEST_GLOBS = ['test/**', 'tests/**', '**/*.test.*', '**/*.spec.*', '**/__tests__/**', '**/*_test.*'];

export interface ContractParams {
  config: FactoryConfig;
  repo?: RepoSpec;
  slice?: Slice;
  /** The work only adds tests for code that already works. */
  testsOnly?: boolean;
}

function budgets(config: FactoryConfig, maxTurns: number, overrides: Partial<AgentContract['budgets']> = {}): AgentContract['budgets'] {
  return {
    maxTurns,
    timeoutMs: config.budgets.stageTimeoutMs,
    maxUsd: config.drivers.claudeCode.maxUsdPerStage,
    maxOutputBytes: config.budgets.maxOutputBytes,
    maxChangedLines: config.budgets.maxChangedLines,
    maxFiles: config.budgets.maxFiles,
    ...overrides,
  };
}

/** The role registry: least privilege and least knowledge, per role. */
export function contractFor(role: Role, p: ContractParams): AgentContract {
  const { config, repo, slice } = p;
  const testCmd = repo?.testCommand ? [repo.testCommand] : [];
  const lintCmd = repo?.lintCommand ? [repo.lintCommand] : [];
  // One test file at a time, for the two roles that run tests while they work. Limited to the repo's test globs.
  const fileCmd = repo?.testFileCommand && isFileCommand(repo.testFileCommand) ? [repo.testFileCommand] : [];
  const shellFileGlobs = repo?.testGlobs ?? DEFAULT_TEST_GLOBS;
  const testGlobs = slice?.testPaths?.length ? slice.testPaths : repo?.testGlobs ?? DEFAULT_TEST_GLOBS;
  const noWrite = { ...budgets(config, 3), maxChangedLines: 0, maxFiles: 0 };

  switch (role) {
    case 'analyst':
      return {
        role, version: '1.0.0', purpose: 'Turn the user\'s description of their environment into a verifiable manifest.',
        inputs: ['user-answer', 'probe-results'], output: 'AnalystExtraction',
        tools: { allow: [], deny: ALWAYS_DENY }, fs: { read: [], write: [] }, shell: [], network: 'driver-only',
        budgets: noWrite, gates: ['schema'], tripwires: ['canary-leak', 'tool-violation', 'injection-marker', 'budget-exceeded'],
      };
    case 'supervisor':
      return {
        role, version: '1.0.0', purpose: 'Assess scope readiness and complexity of a work request.',
        inputs: ['work-request', 'repo-profile'], output: 'ScopeAssessment',
        tools: { allow: [], deny: ALWAYS_DENY }, fs: { read: [], write: [] }, shell: [], network: 'driver-only',
        budgets: noWrite, gates: ['schema'], tripwires: ['canary-leak', 'tool-violation', 'injection-marker', 'budget-exceeded'],
      };
    case 'triager':
      return {
        role, version: '1.0.0', purpose: 'Classify one tracker issue by type, priority and likely size.',
        inputs: ['issue', 'repo-profile'], output: 'TriageAssessment',
        tools: { allow: [], deny: ALWAYS_DENY }, fs: { read: [], write: [] }, shell: [], network: 'driver-only',
        budgets: noWrite, gates: ['schema'], tripwires: ['canary-leak', 'tool-violation', 'injection-marker', 'budget-exceeded'],
      };
    case 'spec-writer':
      return {
        role, version: '1.0.0', purpose: 'Write a testable specification (Gherkin ACs) for the request.',
        inputs: ['work-request', 'repo-map', 'repo-profile'], output: 'Spec',
        tools: { allow: ['read', 'search'], deny: ALWAYS_DENY }, fs: { read: ['**'], write: [] }, shell: [], network: 'driver-only',
        budgets: { ...budgets(config, 12), maxChangedLines: 0, maxFiles: 0 }, gates: ['schema', 'scope'], tripwires: ALL_TRIPWIRES,
      };
    case 'architect':
      return {
        role, version: '1.0.0', purpose: 'Design the change (ADR, interfaces) and slice it into small PRs.',
        inputs: ['spec', 'repo-map', 'repo-profile'], output: 'Design',
        tools: { allow: ['read', 'search'], deny: ALWAYS_DENY }, fs: { read: ['**'], write: [] }, shell: [], network: 'driver-only',
        budgets: { ...budgets(config, 20), maxChangedLines: 0, maxFiles: 0 }, gates: ['schema', 'scope'], tripwires: ALL_TRIPWIRES,
      };
    case 'test-engineer':
      return {
        role, version: '1.0.0', purpose: 'Write failing tests that encode the slice acceptance criteria (TDD red).',
        inputs: ['slice', 'spec', 'repo-profile', 'review-feedback'], output: 'TestReport',
        tools: { allow: ['read', 'search', 'edit', 'write', 'shell'], deny: ALWAYS_DENY },
        fs: { read: ['**'], write: testGlobs }, shell: [...testCmd, ...fileCmd, ...lintCmd], shellFileGlobs, network: 'driver-only',
        budgets: budgets(config, 30),
        gates: ['schema', 'scope', 'protected-paths', 'tests-only', ...(p.testsOnly ? ['tests-green', 'mistakes-caught'] as const : ['tests-red'] as const), 'diff-budget', 'secret-scan'],
        tripwires: ALL_TRIPWIRES,
      };
    case 'developer':
      return {
        role, version: '1.0.0', purpose: 'Make the failing tests pass with a minimal, clean, modular change (TDD green).',
        inputs: ['slice', 'spec', 'design', 'failing-tests', 'review-feedback'], output: 'ChangeReport',
        tools: { allow: ['read', 'search', 'edit', 'write', 'shell'], deny: [...ALWAYS_DENY, ...testGlobs.map((g) => `write:${g}`)] },
        fs: { read: ['**'], write: slice?.sourcePaths?.length ? slice.sourcePaths : repo?.sourceGlobs ?? ['src/**', 'lib/**'] },
        shell: [...testCmd, ...fileCmd, ...lintCmd], shellFileGlobs, network: 'driver-only',
        budgets: budgets(config, 40),
        gates: ['schema', 'scope', 'protected-paths', 'tests-unmodified', 'tests-green', ...(lintCmd.length ? (['lint'] as const) : []), 'diff-budget', 'secret-scan'],
        tripwires: ALL_TRIPWIRES,
      };
    case 'reviewer':
      return {
        role, version: '1.0.0', purpose: 'Review the diff against the ACs, design and code-health standards.',
        inputs: ['diff', 'slice', 'spec', 'design'], output: 'Review',
        tools: { allow: ['read', 'search'], deny: ALWAYS_DENY }, fs: { read: ['**'], write: [] }, shell: [], network: 'driver-only',
        budgets: { ...budgets(config, 15), maxChangedLines: 0, maxFiles: 0 }, gates: ['schema', 'scope', 'review-approved'], tripwires: ALL_TRIPWIRES,
      };
    case 'mistake-planner':
      return {
        role, version: '1.0.0', purpose: 'Plan small mistakes in the code that new tests must catch.',
        inputs: ['slice', 'spec', 'repo-profile'], output: 'MistakePlan',
        tools: { allow: ['read', 'search'], deny: ALWAYS_DENY }, fs: { read: ['**'], write: [] }, shell: [], network: 'driver-only',
        budgets: { ...budgets(config, 15), maxChangedLines: 0, maxFiles: 0 }, gates: ['schema', 'scope'], tripwires: ALL_TRIPWIRES,
      };
    case 'security':
      return {
        role, version: '1.0.0', purpose: 'Threat-model the change, vet code and attack-surface delta.',
        inputs: ['diff', 'surface-delta', 'scanner-findings', 'slice'], output: 'SecurityReport',
        tools: { allow: ['read', 'search'], deny: ALWAYS_DENY }, fs: { read: ['**'], write: [] }, shell: [], network: 'driver-only',
        budgets: { ...budgets(config, 15), maxChangedLines: 0, maxFiles: 0 }, gates: ['schema', 'scope', 'security-pass'], tripwires: ALL_TRIPWIRES,
      };
    case 'auditor':
      return {
        role, version: '1.0.0', purpose: 'Audit process compliance and quality of the completed run.',
        inputs: ['ledger-extract'], output: 'AuditReport',
        tools: { allow: [], deny: ALWAYS_DENY }, fs: { read: [], write: [] }, shell: [], network: 'driver-only',
        budgets: noWrite, gates: ['schema', 'chain-verified'], tripwires: ['canary-leak', 'tool-violation', 'injection-marker', 'budget-exceeded'],
      };
  }
}

export const ROLES: Role[] = ['analyst', 'supervisor', 'spec-writer', 'architect', 'test-engineer', 'developer', 'reviewer', 'security', 'auditor'];
