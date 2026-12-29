import { z } from 'zod';

/** Every agent returns exactly one of these typed outputs. Untyped output fails the stage. */

export const CredentialRef = z.object({
  id: z.string(),
  kind: z.enum(['claude-sso', 'copilot-sso', 'gh-cli', 'ssh-agent', 'git-credential-helper', 'env-ref']),
  /** A reference, never a value: host name, env var NAME, ssh key fingerprint, etc. */
  ref: z.string(),
  scope: z.string().describe('what this credential is used for, e.g. "clone+push github.com/acme/*"'),
});

export const RepoSpec = z.object({
  id: z.string(),
  name: z.string(),
  location: z.string().describe('local path or remote git URL'),
  defaultBranch: z.string().optional(),
  testCommand: z.string().optional(),
  testFileCommand: z.string().optional().describe('runs one test file, e.g. "node --test {file}"; agents iterate with it, gates always run testCommand'),
  lintCommand: z.string().optional(),
  installCommand: z.string().optional().describe('dependency install run by the factory (not agents) in each worktree'),
  sourceGlobs: z.array(z.string()).optional(),
  testGlobs: z.array(z.string()).optional(),
  protectedPaths: z.array(z.string()).optional(),
  localNetwork: z.boolean().optional().describe('the tests connect to servers they start on this machine. On macOS this lets them reach every local server, not only their own'),
});

export const EnvironmentManifest = z.object({
  driver: z.object({
    name: z.enum(['claude-code', 'copilot', 'mock']),
    ssoConfirmed: z.boolean(),
    model: z.string().optional(),
  }),
  repos: z.array(RepoSpec),
  credentials: z.array(CredentialRef),
  permissions: z.object({
    push: z.boolean(),
    openPr: z.enum(['none', 'draft', 'ready']),
    branchPrefix: z.string(),
  }),
  constraints: z.object({ maxChangedLines: z.number().int().positive(), maxFiles: z.number().int().positive() }),
  notes: z.array(z.string()),
});
export type EnvironmentManifest = z.infer<typeof EnvironmentManifest>;
export type RepoSpec = z.infer<typeof RepoSpec>;

/** What the analyst extracts from one free-text answer (LLM or heuristic). */
export const AnalystExtraction = z.object({
  driver: z.enum(['claude-code', 'copilot', 'mock']).optional(),
  ssoConfirmed: z.boolean().optional(),
  repoLocations: z.array(z.string()).optional(),
  testCommand: z.string().optional(),
  testFileCommand: z.string().optional().describe('command for a single test file, with {file} where the path goes'),
  credentials: z.array(CredentialRef.omit({ id: true })).optional(),
  push: z.boolean().optional(),
  openPr: z.enum(['none', 'draft', 'ready']).optional(),
  branchPrefix: z.string().optional(),
  maxChangedLines: z.number().int().positive().optional(),
  protectedPaths: z.array(z.string()).optional(),
  secretDetected: z.boolean().describe('true if the user pasted something that looks like a secret value'),
  notes: z.array(z.string()).optional(),
});
export type AnalystExtraction = z.infer<typeof AnalystExtraction>;

export const ScopeAssessment = z.object({
  ready: z.boolean(),
  score: z.number().min(0).max(100),
  missing: z.array(z.string()),
  vagueTerms: z.array(z.string()),
  questions: z.array(z.string()).max(5),
});
export type ScopeAssessment = z.infer<typeof ScopeAssessment>;

export const ComplexityAssessment = z.object({
  score: z.number().min(0).max(10),
  track: z.enum(['XS', 'S', 'M', 'L', 'XL']),
  factors: z.array(z.object({ name: z.string(), weight: z.number(), evidence: z.string() })),
  rationale: z.string(),
});
export type ComplexityAssessment = z.infer<typeof ComplexityAssessment>;

/** The Triager's reading of one tracker issue, written back as labels (type:, priority:, size:). */
export const TriageAssessment = z.object({
  type: z.enum(['bug', 'feature', 'chore', 'question']),
  priority: z.enum(['P0', 'P1', 'P2', 'P3']).describe('P0: broken or unsafe now; P1: important, soon; P2: normal; P3: nice to have'),
  size: z.enum(['XS', 'S', 'M', 'L', 'XL']).describe('the factory track the work would likely need'),
  rationale: z.string().describe('one or two sentences a maintainer can check'),
});
export type TriageAssessment = z.infer<typeof TriageAssessment>;

export const AcceptanceCriterion = z.object({
  id: z.string(),
  scenario: z.string(),
  given: z.string(),
  when: z.string(),
  then: z.string(),
});

export const Spec = z.object({
  title: z.string(),
  problem: z.string(),
  goals: z.array(z.string()),
  nonGoals: z.array(z.string()),
  acceptanceCriteria: z.array(AcceptanceCriterion).min(1),
  constraints: z.array(z.string()),
  assumptions: z.array(z.string()),
  openQuestions: z.array(z.string()),
});
export type Spec = z.infer<typeof Spec>;

export const Slice = z.object({
  id: z.string(),
  title: z.string(),
  acceptanceCriteria: z.array(z.string()).describe('AC ids this slice satisfies'),
  sourcePaths: z.array(z.string()).describe('globs the developer may write'),
  testPaths: z.array(z.string()).describe('globs the test engineer may write'),
  estimatedLines: z.number().int().nonnegative(),
  dependsOn: z.array(z.string()),
});
export type Slice = z.infer<typeof Slice>;

export const Design = z.object({
  summary: z.string(),
  adr: z.object({ context: z.string(), decision: z.string(), consequences: z.string(), alternatives: z.array(z.string()) }),
  modules: z.array(z.object({ name: z.string(), responsibility: z.string(), files: z.array(z.string()) })),
  interfaces: z.array(z.object({ name: z.string(), signature: z.string(), module: z.string() })),
  risks: z.array(z.object({ risk: z.string(), mitigation: z.string(), severity: z.enum(['low', 'medium', 'high']) })),
  slices: z.array(Slice).min(1),
});
export type Design = z.infer<typeof Design>;

export const TestReport = z.object({
  testsAdded: z.array(z.object({ file: z.string(), name: z.string(), coversAc: z.string() })).min(1),
  expectedFailureReason: z.string(),
  notes: z.array(z.string()),
});
export type TestReport = z.infer<typeof TestReport>;

export const MistakePlan = z.object({
  mistakes: z.array(z.object({
    file: z.string().describe('Source file of the slice to change'),
    original: z.string().min(1).describe('Exact text to replace; occurs only once in the file'),
    replacement: z.string().describe('Text that replaces original; empty removes it'),
    breaks: z.string().min(1).describe('The acceptance-criterion behaviour this mistake breaks'),
  })).min(1).max(8).describe('Small mistakes that new tests must catch'),
});
export type MistakePlan = z.infer<typeof MistakePlan>;

export const ChangeReport = z.object({
  summary: z.string(),
  filesChanged: z.array(z.string()),
  concerns: z.array(z.string()),
  followUps: z.array(z.string()),
});
export type ChangeReport = z.infer<typeof ChangeReport>;

export const Review = z.object({
  verdict: z.enum(['approve', 'request-changes']),
  summary: z.string(),
  findings: z.array(
    z.object({
      severity: z.enum(['blocker', 'major', 'minor', 'nit']),
      file: z.string(),
      line: z.number().int().optional(),
      message: z.string(),
      suggestion: z.string().optional(),
    }),
  ),
});
export type Review = z.infer<typeof Review>;

export const SecurityFinding = z.object({
  severity: z.enum(['critical', 'high', 'medium', 'low', 'info']),
  cwe: z.string().optional(),
  file: z.string().optional(),
  message: z.string(),
  remediation: z.string(),
});
export type SecurityFinding = z.infer<typeof SecurityFinding>;

export const SecurityReport = z.object({
  verdict: z.enum(['pass', 'block']),
  summary: z.string(),
  stride: z.object({
    spoofing: z.string(),
    tampering: z.string(),
    repudiation: z.string(),
    informationDisclosure: z.string(),
    denialOfService: z.string(),
    elevationOfPrivilege: z.string(),
  }),
  findings: z.array(SecurityFinding),
  surfaceDelta: z.array(z.object({ kind: z.string(), description: z.string(), justified: z.boolean() })),
});
export type SecurityReport = z.infer<typeof SecurityReport>;

export const AuditReport = z.object({
  overall: z.number().min(0).max(100),
  dimensions: z.array(z.object({ name: z.string(), score: z.number().min(0).max(100), notes: z.string() })),
  compliance: z.object({
    chainOk: z.boolean(),
    contractsIssued: z.number().int(),
    stagesWithoutContract: z.number().int(),
    gatesFailed: z.number().int(),
    tripwires: z.number().int(),
  }),
  findings: z.array(z.string()),
  recommendations: z.array(z.string()),
});
export type AuditReport = z.infer<typeof AuditReport>;

export const OUTPUT_SCHEMAS = {
  AnalystExtraction,
  EnvironmentManifest,
  ScopeAssessment,
  ComplexityAssessment,
  TriageAssessment,
  Spec,
  Design,
  TestReport,
  MistakePlan,
  ChangeReport,
  Review,
  SecurityReport,
  AuditReport,
} as const;
export type OutputKind = keyof typeof OUTPUT_SCHEMAS;

/** JSON Schema handed to drivers (draft-07, no $schema marker: the widest-compatible form). */
export function jsonSchemaFor(kind: OutputKind): Record<string, unknown> {
  const { $schema: _drop, ...schema } = z.toJSONSchema(OUTPUT_SCHEMAS[kind], { target: 'draft-7' }) as Record<string, unknown>;
  return schema;
}
