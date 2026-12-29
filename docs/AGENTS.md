# Agents, Contracts & Playbooks

Every agent is a **role** with three parts:

1. **Contract.** What it may see, do and touch, and what it must return. The contract is hashed and
   recorded in the ledger (`contract.issued`) before the agent starts. The auditor later checks
   that the agent stayed inside it.
2. **Playbook.** Industry best practice, written as steering instructions for that SDLC phase.
3. **Output schema.** A zod schema, exported as JSON Schema to the driver (`--json-schema` on Claude
   Code) and validated by the factory. Output that doesn't validate fails the stage.

The source of truth is [`src/contracts/roles.ts`](../src/contracts/roles.ts) (contracts) and
[`src/contracts/playbooks.ts`](../src/contracts/playbooks.ts) (steering text).

## Contract shape

```ts
interface AgentContract {
  role: Role;                 // analyst | supervisor | spec-writer | architect | mistake-planner
                              // | test-engineer | developer | reviewer | security | auditor
  version: string;            // contracts are versioned; changes are new events
  purpose: string;
  inputs: ArtifactKind[];     // least knowledge: the ONLY artifacts the context builder may pass
  output: OutputKind;         // exactly one typed output
  tools: { allow: string[]; deny: string[] };   // least privilege, mapped per driver
  fs: { read: string[]; write: string[] };      // globs, relative to the stage worktree
  shell: string[];            // the commands it may run, e.g. the repo's test command; no arguments but test files and a test name
  shellFileGlobs?: string[];  // which test files those commands take; a `{file}` entry takes exactly one
  network: 'none' | 'driver-only';
  budgets: { maxTurns; timeoutMs; maxUsd; maxOutputBytes; maxChangedLines; maxFiles };
  gates: GateId[];            // deterministic checks before hand-off
  tripwires: TripwireId[];    // armed for this stage
}
```

## Role matrix

| Role | Sees (inputs) | Tools | Writes | Output | Key gates |
|---|---|---|---|---|---|
| **Analyst** | your answers, probe results | none | nothing | `EnvironmentManifest` | probes green |
| **Supervisor** | work request, verified repo profile | none | nothing | `ScopeAssessment`, `ComplexityAssessment`, `Plan` | DoR rubric, track policy |
| **Spec writer** | request, repo map | Read/Glob/Grep | nothing | `Spec` (Gherkin ACs) | DoR passes |
| **Architect** | spec, repo map, key interfaces | Read/Glob/Grep | nothing | `Design` (ADR, slices) | slice budgets, interfaces named |
| **Test engineer** | slice ACs, design slice, test conventions | Read/Glob/Grep/Edit/Write, `Bash(<test cmd>)` | test paths only | `TestReport` | tests-only scope, **red** |
| **Mistake planner** (tests-only work) | slice ACs, spec, repo profile | Read/Glob/Grep | nothing | `MistakePlan` | at least one mistake can be planted |
| **Developer** | slice ACs, design slice, failing test names | Read/Glob/Grep/Edit/Write, `Bash(<test cmd>)`, `Bash(<lint cmd>)` | slice source paths only (not tests) | `ChangeReport` | scope, tests untouched, **green**, diff budget |
| **Reviewer** | diff, slice ACs, design slice | Read/Glob/Grep | nothing | `Review` | verdict approve |
| **Security** | diff, surface-area delta, dependency delta | Read/Glob/Grep | nothing | `SecurityReport` (STRIDE) | no high/critical |
| **Auditor** | ledger extract for the run (no code access) | none | nothing | `AuditReport` | — |

`integrator` isn't an LLM. It is deterministic factory code that commits, verifies the chain and
pushes or opens a PR only if the manifest allows it.

Every role, always: no MCP servers (`--strict-mcp-config`), no web tools, no session persistence, no
user or project settings (`--restricted`), `--permission-mode dontAsk` (anything not allowed is
denied), scrubbed environment, a fresh worktree, armed tripwires.

## Playbooks (steering summary)

### Analyst: environment discovery
* Discover before you assume: ask about the runtime, VCS host, SSO, CI, branch policy and protected paths.
* Never ask for or accept secret values. Record a *reference* to how a credential is obtained.
* Every claim gets a probe (access, auth, baseline tests). An unverified repo is not factory-ready.
* Record constraints explicitly: PR budget, branch prefix, whether push or PR is allowed.

### Supervisor: scope, complexity, dispatch
* **Definition of Ready** (Scrum / INVEST): independent, negotiable, valuable, estimable, small, testable.
* Acceptance criteria must be testable (Given/When/Then). Flag vague words ("fast", "etc", "robust").
* Explicit non-goals stop scope creep. Ask, don't guess. At most 5 questions per round.
* Complexity from evidence (files, modules, risk domains), not from how long the prose is.
* Small batches (DORA: smaller changes give lower change-fail rate). Slice vertically. Each slice ships value and is independently reviewable.

### Spec writer: product and requirements
* Problem first, then outcome, then solution. Each AC is observable behaviour, not implementation.
* Use Gherkin: `Given / When / Then`, one behaviour per scenario, include edge and error cases.
* List assumptions and open questions, and don't invent requirements.

### Architect: design
* Write an ADR (context, decision, consequences, alternatives considered) for the change.
* Respect existing architecture and conventions, and favour the smallest design that works (YAGNI).
* Define module boundaries and interfaces first. High cohesion, low coupling (SOLID, ports and adapters).
* Slice so each slice is ≤ budget, has its own tests, and declares `dependsOn`.
* Name risks and mitigations: data migration, backward compatibility, performance, security.

### Test engineer: tests first
* TDD red phase: write the smallest set of tests that encode the ACs, and they must fail for the right reason.
* Arrange-Act-Assert, one behaviour per test, descriptive names, no logic in tests.
* Cover the happy path, boundaries, error paths and regression cases. Deterministic: no sleeps, network or clock without fakes.
* Follow the repo's existing test framework and conventions. Never touch production code.
* In tests-only work the code already works, so the tests must pass now and catch the mistakes the factory plants.

### Mistake planner: checking new tests
* Runs only for tests-only work. Plans up to 8 small mistakes that a careful developer could make, each breaking a behaviour
  that an acceptance criterion names. The test engineer never sees them.
* Each is one small replacement in one source file of the slice. It changes logic only, and the code must still build.

### Developer: implement
* TDD green, then refactor: make the failing tests pass with the minimal clean change.
* Keep the diff small and focused. Don't do drive-by refactors, reformat or rename unrelated code.
* Follow the repo's style, patterns and module boundaries. Modular functions with clear names and handled errors.
* Never edit tests to make them pass. If a test seems wrong, report it in `ChangeReport.concerns`.
* Don't add dependencies unless the design allows it. No secrets, no network calls, no debug leftovers.

### Reviewer: code review
* Review against the ACs and the design first, then correctness, readability and maintainability.
* Check: error handling, edge cases, naming, duplication, complexity, test quality, unintended behaviour changes.
* Findings are specific (file:line), actionable, and graded (blocker / major / minor / nit).
* Approve when it is good and safe, not perfect (Google eng-practices standard).

### Security: application security
* Threat-model the change with STRIDE (spoofing, tampering, repudiation, information disclosure, denial of service, elevation of privilege).
* Check OWASP Top 10 and the CWE Top 25: injection, broken access control, crypto misuse, SSRF, deserialization, path traversal.
* Secrets: none in code, config or logs. Dependencies: new or changed packages and known advisories.
* Surface-area delta: new endpoints, inputs, env vars, file and network access, permissions. Each must be justified.
* Grade by CVSS-like severity. High or critical blocks the PR.

### Auditor: engagement quality
* Verify ledger chain integrity and that every stage had a contract, a passing gate and stayed in scope.
* Assess outcome quality: AC coverage, test quality, diff size, design adherence, security posture.
* Assess process quality: clarifications needed, loops, tripwires, human interventions, cost and time.
* Produce a scored report (0–100 per dimension) with concrete recommendations for factory config.

## Driver mapping

| Contract field | Claude Code (`claude -p`) | Copilot CLI (`copilot -p`) |
|---|---|---|
| tools.allow | `--tools`, `--allowedTools` | `--available-tools`, `--allow-tool` |
| tools.deny | `--disallowedTools` | `--deny-tool` (always wins) |
| shell | `Bash(<cmd> *)` allow rules, and a hook (`shell-guard.ts`) that refuses any line the contract doesn't allow | `shell(<cmd>)` allow rules, which can't limit arguments: a bad argument or redirect halts the run instead |
| shell `{file}` entry | allow rule plus a Bash `PreToolUse` hook (`src/drivers/shell-guard.ts`) that blocks anything but one test file | not granted: rules can't limit arguments |
| fs.write | `Edit(<glob>)` / `Write(<glob>)` rules + post-hoc scope gate | `write(<glob>)` rules + post-hoc scope gate |
| no MCP | `--strict-mcp-config --mcp-config '{"mcpServers":{}}'` | `--disable-builtin-mcps`, no additional config |
| no settings or instructions | `--restricted`, `--setting-sources ''` | `--no-custom-instructions` |
| budgets | `--max-turns`, `--max-budget-usd`, factory timeout | `--max-ai-credits`, factory timeout |
| structured output | `--output-format stream-json --json-schema` | `--output-format json` plus a fenced JSON block |
| cwd | stage worktree | `-C <worktree>`, `--disallow-temp-dir` |

The post-hoc **scope gate** (git diff against `fs.write`) is the real boundary. Driver flags are
defense in depth.
