# lightsOff — Dark Factory Architecture

> A local, auditable software factory. Humans describe intent; a supervisor turns it into
> small, verified, security-vetted pull requests produced by isolated, least-privilege agents.
> Every step is an immutable entry in a hash-chained ledger.

## 1. Design principles

| Principle | What it means in lightsOff |
|---|---|
| **Immutable by default** | Every interaction, decision, contract, output, gate verdict and tripwire is an append-only event in a SHA-256 hash chain (`.factory/ledger.db`). Artifacts are content-addressed, read-only blobs. Read models are *projections*; nothing is ever updated in place. |
| **Least privilege** | Each agent gets a contract that lists exactly which tools, file paths (read/write), shell commands and network it may use. The driver CLI is started with only those permissions (`--tools`, `--allowedTools`, `--permission-mode dontAsk`, `--restricted`, `--strict-mcp-config` / Copilot `--available-tools`, `--deny-tool`). |
| **Least knowledge** | A context builder hands each agent only the artifacts its contract names (e.g. the developer sees the slice's acceptance criteria and the failing tests, not the conversation, credentials or other slices). Each agent session is fresh and not persisted. |
| **Gated hand-offs** | An agent produces exactly one typed output. It moves on only after deterministic gates (schema, scope, diff budget, red/green tests, scanners) and, where configured, a human pass. |
| **Assume breach** | Tripwires (canary tokens, decoy secrets, tool-policy violations, scope breaches, protected-path edits, injection markers, budget overruns, ledger tampering) halt the run, kill the process group and quarantine the workspace. |
| **Small batches** | The supervisor slices work so each PR stays within a change budget (default ≤ 200 changed lines, ≤ 8 files). Oversized work is split or sent back. |
| **Deterministic core, probabilistic edges** | Scoping rubrics, complexity scoring, gates and tripwires are plain code. LLM judgment adds to them and is never the only control. |
| **Local only** | Everything runs on your machine. The only egress is the AI driver's own API (via your enterprise SSO session) and, if enabled, `git push` / `gh pr create`. |

## 2. System overview

```
 ┌──────────────────────────── Web UI (React, SSE live updates) ────────────────────────────┐
 │  Command Center │ Setup (Analyst) │ Work (Supervisor) │ Runs │ Ledger │ Agents/Contracts │
 └──────────────▲───────────────────────────────────────────────────────────────▲───────────┘
                │ REST + Server-Sent Events                                     │
 ┌──────────────┴──────────────── Factory server (Node 26, TypeScript) ─────────┴───────────┐
 │  Analyst ──► Environment manifest ──► Probes ──► Verified landscape                       │
 │  Supervisor ──► Scope (DoR) ──► Complexity ──► Plan/slices ──► Queue                      │
 │  Pipeline per slice:  test-engineer ► developer ► reviewer ► security ► integrator         │
 │  Auditor (post-run)                                                                      │
 │  ┌──────────────┐ ┌──────────────┐ ┌───────────────┐ ┌────────────┐ ┌──────────────────┐  │
 │  │ Agent runtime│ │ Gates        │ │ Tripwires     │ │ Telemetry  │ │ Context builder  │  │
 │  └──────┬───────┘ └──────────────┘ └───────────────┘ └────────────┘ └──────────────────┘  │
 │         │ Driver interface                                                               │
 │  ┌──────┴──────────┬─────────────────┬──────────────┐                                     │
 │  │ Claude Code CLI │ Copilot CLI     │ Mock (sim)   │                                     │
 │  └─────────────────┴─────────────────┴──────────────┘                                     │
 │  Sandbox: factory-owned mirror ► per-stage git worktree ► scrubbed env ► (optional Docker) │
 │  Ledger: SQLite append-only, hash-chained, UPDATE/DELETE blocked by triggers ► CAS blobs  │
 └──────────────────────────────────────────────────────────────────────────────────────────┘
```

## 3. Lifecycle

### 3.1 Setup — the Analyst (once, then on change)

1. **Interview.** The Analyst asks you to describe your environment: which AI driver (Claude Code
   Enterprise / GitHub Copilot Enterprise), where repos live (local paths or remote URLs), how you
   authenticate (SSO session already logged in, `gh` CLI, SSH keys), what the factory may do
   (push branches? open draft PRs?), and the guard rails (protected paths, branch prefix, PR budget).
2. **Manifest.** Answers become an `EnvironmentManifest`. Credentials are recorded **by
   reference only** (`gh-cli@github.com`, `claude-sso`, `ssh-agent`, `env:NPM_TOKEN`). Secret
   values never enter the ledger, prompts or agent environments.
3. **Probes.** The factory checks each claim without an LLM: driver installed and logged in
   (`claude auth status`, `copilot --version`), `git ls-remote` access, mirror clone, stack and
   test command detection, and a **baseline test run** on a clean worktree.
4. **Verified landscape.** Only repos with a green baseline become `factory-ready`. Work can target
   only verified repos. This is what makes "lights off" possible: the landscape is known, tested
   and reachable before any agent touches it.

### 3.2 Intake — the Supervisor

You write a spec or ask for one ("write a spec for rate limiting on /login in repo X").

1. **Scope (Definition of Ready).** A rubric checks for a target repo, a problem statement,
   testable acceptance criteria, non-goals, constraints and vague language. If something is
   missing, the supervisor asks targeted questions or offers to have the Spec agent draft one.
2. **Complexity.** A weighted score from estimated files, modules, risk domains (auth, crypto,
   payments, migrations, concurrency, public API), new dependencies and the repo's test health puts the
   work on a **track**:

   | Track | Score | Stages | Human gates |
   |---|---|---|---|
   | XS | ≤ 2 | spec → test → dev → review → security → PR | PR approval |
   | S  | ≤ 4 | same as XS | PR approval |
   | M  | ≤ 6 | + architect, slicing | plan + PR |
   | L  | ≤ 8 | + architect, threat model, at most 3 parallel slices | plan + design + PR |
   | XL | > 8 | **refused**: split into epics | — |

3. **Plan & dispatch.** The supervisor builds a plan of slices, each within the PR budget and
   each with its own contract set, and queues agents up to the configured parallelism.

### 3.3 Pipeline per slice

| # | Stage | Agent | Gate before hand-off |
|---|---|---|---|
| 1 | Spec | `spec-writer` (skipped if you accepted a drafted spec) | output validates as `Spec` (Gherkin ACs) |
| 2 | Design (M+) | `architect` | Each slice fits the budget; interfaces named; ADR present |
| 3 | Tests first | `test-engineer` | Only test paths changed; **new tests fail (red)**; existing tests still pass |
| 4 | Implement | `developer` | Only slice paths changed; tests unmodified; **all tests green**; diff budget held |
| 5 | Review | `reviewer` | Verdict `approve` (up to N fix-up loops back to developer) |
| 6 | Security | `security` | No high/critical findings; secret scan clean; surface-area changes declared |
| 7 | Integrate | `integrator` (deterministic) | Ledger chain verified; commit trailers; branch pushed / draft PR opened if allowed |
| 8 | Audit | `auditor` | Writes the quality and compliance report for the whole run |

Each stage runs in its **own fresh git worktree** from the factory-owned mirror, never in your
checkout. Agents never run `git`; the factory commits each stage's output with trailers
(`Factory-Run`, `Factory-Stage`, `Factory-Contract`, `Factory-Ledger-Seq`), so every commit traces
to its contract and ledger entry.

## 4. The immutable store

* **Ledger** — `events(seq, id, ts, stream, type, actor, payload, payload_hash, prev_hash, hash)`.
  `hash = sha256(prev_hash ‖ seq ‖ ts ‖ stream ‖ type ‖ actor ‖ payload_hash)`. SQLite triggers
  abort any `UPDATE` or `DELETE`. `verifyChain()` runs on startup, at every integration gate and
  on demand from the UI.
* **Blobs** — content-addressed (`.factory/blobs/sha256/ab/cdef…`), written once with mode `0444`.
  Large outputs (diffs, transcripts, reports) live here and the ledger stores their hash.
* **Projections** — environment, work items, runs, agents and KPIs are folded from events in
  memory and streamed to the UI. Rebuildable at any time from the ledger.

## 5. Telemetry

Every agent emits OpenTelemetry-shaped events (`traceId` = run, `spanId` = stage, attributes:
role, driver, model, tool, tokens, cost, duration, files touched). They are written to the ledger
(`agent.telemetry`) and streamed live to the dashboard. Set `telemetry.otlpEndpoint` to also
export OTLP/HTTP JSON to a local collector (Jaeger, Grafana Tempo/Alloy, both Apache-2.0).

## 6. Module map

```
src/core       ledger, blobs, canonical hashing, events, config, projections
src/contracts  agent contracts, output schemas (zod → JSON Schema), role registry, playbooks
src/drivers    driver interface; claude-code, copilot, mock adapters
src/sandbox    mirrors, worktrees, scrubbed env, bounded process execution
src/safety     gates, tripwires, scanners
src/agents     runtime, least-knowledge context, analyst, supervisor, pipeline, auditor, queue
src/server     HTTP API, SSE stream, static UI
web/           React dashboard (Vite)
```

Dependencies are deliberately few and permissively licensed: `zod` (MIT), `react` / `react-dom`
(MIT), `vite` and `@vitejs/plugin-react` (MIT), `typescript` (Apache-2.0). Storage uses Node's
built-in `node:sqlite`; the server uses `node:http`.

## 7. Roadmap / extension points

* Docker sandbox profile with an egress-allowlist proxy (driver API only) per stage.
* Per-stage dependency caching (the factory currently runs the repo's install command, with `--ignore-scripts`, in each worktree).
* Pluggable scanners: gitleaks (MIT), osv-scanner (Apache-2.0), Trivy (Apache-2.0), when installed.
* Signed ledger checkpoints (Sigstore-style) to anchor the chain head externally.
* Multi-repo work items with cross-repo slice dependencies.
