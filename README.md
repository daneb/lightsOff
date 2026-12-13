<div align="center">

# lightsOff

### The local dark software factory

**Describe the change. Go do something else.**<br>
A supervised team of AI agents ships it: test-first, least-privilege, in small PRs, with every step on an immutable ledger.

[![License: MIT OR Apache-2.0](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-22d3ee)](#license)
[![Node ≥ 24](https://img.shields.io/badge/node-%E2%89%A5%2024-34d399)](#quick-start-60-seconds-no-api-key)
[![Runs locally](https://img.shields.io/badge/runs-100%25%20local-a78bfa)](#security-model)
[![Drivers](https://img.shields.io/badge/drivers-Claude%20Code%20%C2%B7%20Copilot-f59e0b)](#bring-your-own-agent)
[![Status: alpha](https://img.shields.io/badge/status-alpha-f87171)](docs/ROADMAP.md)

<img src="docs/images/live-run.png" alt="The lightsOff command dashboard: a run moving through spec, tests, developer, review and security while a rogue agent's run is halted by a tripwire" width="960">

<sub>A live run (top) moving through the pipeline while a rogue agent (middle) is caught touching decoy credentials and halted. This is the real dashboard running the built-in demo driver: no LLM, $0.</sub>

</div>

---

## Sit back. The factory builds.

A *dark factory* runs with the lights off: no one on the floor, because the line is trustworthy enough
not to need watching. lightsOff applies that idea to software. You bring intent and a repo. The factory
brings the process a careful senior team would follow, and it enforces that process with code, not prompts.

* An **Analyst** maps your environment once, and proves it: SSO, repo access, a clean clone and a **green baseline**.
* A **Supervisor** won't dispatch vague work. It scores scope readiness, sizes the change and asks precise questions.
* **Nine specialist agents** (spec, architect, tests, developer, reviewer, security, auditor and more) each work
  in their own throwaway worktree, under a contract that says exactly what they may read, write and run.
* **Twelve deterministic gates** stand between every hand-off. An LLM never grades its own work.
* **Tripwires** watch for breakouts: canary tokens, decoy credentials, tool-policy violations and scope escapes.
  A critical trip kills the agent, quarantines its workspace and halts the run.
* An **Auditor** grades every run, including the failed and halted ones. Every event lands on a
  **hash-chained, append-only ledger** you can verify at any time.

It all runs on your machine. Your checkout is never touched. Nothing is pushed unless you allow it **and** approve the run.

## Why not just run an agent in a terminal?

You can, and for exploration you should. But when you want to *delegate* work and trust the result,
a raw agent gives you none of the controls you'd demand from a human team.

| | An agent in your terminal | lightsOff |
|---|---|---|
| **Scope** | Whatever you typed | Definition-of-Ready rubric and a complexity track. Vague asks get questions; XL asks get split. |
| **Tests** | Optional, written after | Tests first and **proven red**, then made green. The developer agent can't edit the tests. |
| **Permissions** | Your shell, your env, your tokens | A per-role contract compiled to CLI permission flags. Scrubbed env, no MCP servers, no web. |
| **Knowledge** | The whole repo plus the chat history | Only the inputs its contract lists. What was withheld is recorded. |
| **Breakouts** | You notice, maybe | Canaries, decoys and a tool-policy strike budget. Kill, quarantine, halt. |
| **PR size** | Unbounded | A diff budget per slice. Big changes are sliced into small, dependency-ordered PRs. |
| **Record** | Scrollback | A tamper-evident ledger that rebuilds every PR's full history: prompts, contracts, outputs, gates. |

## Quick start (60 seconds, no API key)

Requires **Node ≥ 24** (built-in TypeScript and `node:sqlite`), **pnpm** and **git**.

```bash
git clone <this-repo-url> lightsOff && cd lightsOff
pnpm setup    # install, build the dashboard, create a demo repo at examples/demo-repo
pnpm start    # → http://127.0.0.1:7431
```

1. **Setup.** Answer the Analyst. Say `mock` to use the built-in simulation driver (no LLM, no tokens),
   give the absolute path of `examples/demo-repo`, and choose local-only. Add or remove repositories later in
   **Setup → Repositories**. Each one is cloned into a factory-owned mirror and must have a green baseline.
2. **Work.** Ask for a **slugify** function with a couple of `Given … When … Then …` bullets.
3. **Command.** Watch the agents work, gates turn green and the ledger fill up in real time.
4. Try it again with `[simulate-breakout]` in the request, and watch a tripwire catch a rogue agent.

When you're ready for real work, run `claude auth login` (Claude Code) or `copilot login` (GitHub Copilot),
then tell the Analyst which one to use.

## How it works

```mermaid
flowchart LR
    you([You]) -->|intent or spec| sup
    subgraph setup [Once]
      an[Analyst] -->|probes: SSO · access · clone · green baseline| land[(Verified landscape)]
    end
    land --> sup[Supervisor<br/>scope · complexity · plan]
    sup -->|questions| you
    sup -->|dispatch| slice
    subgraph slice [Per slice, each stage in a fresh worktree]
      direction LR
      spec[Spec] --> arch[Architect<br/>M+ only] --> test[Tests<br/>must fail] --> dev[Developer<br/>must pass] <--> rev[Reviewer] --> secu[Security<br/>scanners + STRIDE]
    end
    slice --> integ[Integrate<br/>branch · draft PR on approval] --> aud[Auditor]
    slice -. every event .-> ledger[(Hash-chained ledger)]
    aud -. report .-> ledger
```

| Track | When | What runs |
|---|---|---|
| **XS / S** | Small, low-risk change | spec → tests → developer ⇄ reviewer → security → integrate → audit |
| **M / L** | Risk domains, many files or many criteria | adds an **architect** (ADR, interfaces, slicing) and **your plan approval** |
| **XL** | Too big to ship safely | refused, with a request to split it |

Deep dive: [Architecture](docs/ARCHITECTURE.md) · [Agents, contracts & playbooks](docs/AGENTS.md) · [Security model](docs/SECURITY.md) · [Supported stacks](docs/STACKS.md)<br>
Status and next steps: [Roadmap](docs/ROADMAP.md) (what works, known gaps, what's usable today) · [Test plan](docs/TEST-PLAN.md) (real-driver tests, red-team drills, proof criteria)

## A tour

<table>
<tr>
<td width="50%"><b>Every stage, contract and gate, with evidence</b><br><sub>Tests proven red because the implementation doesn't exist yet, then green. Tests unmodified by the developer. Diff within budget. The auditor scores the run.</sub><br><br><img src="docs/images/run.png" alt="Run detail: stages with contracts, gate results, tool calls and the audit score"></td>
<td width="50%"><b>Breakouts get caught, not just logged</b><br><sub>A rogue developer agent reads decoy credentials and tries to send them out. A critical tripwire kills it, quarantines the workspace read-only and halts the run. The audit still happens.</sub><br><br><img src="docs/images/tripwire.png" alt="Halted run: decoy-access tripwire, quarantined workspace and audit findings"></td>
</tr>
<tr>
<td><b>A Supervisor that pushes back</b><br><sub>Vague work isn't dispatched. It gets a readiness score and precise questions, or the Spec Writer drafts Given/When/Then criteria for you to accept.</sub><br><br><img src="docs/images/supervisor.png" alt="Supervisor scoring a vague request 30/100 and asking for acceptance criteria"></td>
<td><b>An Analyst that proves your environment</b><br><sub>Repo access, mirror clone, stack detection and a green baseline, before any agent touches code. A pasted secret is redacted before it ever reaches the ledger.</sub><br><br><img src="docs/images/setup.png" alt="Setup: Analyst interview, repository list and green probes"></td>
</tr>
<tr>
<td><b>An immutable ledger you can verify</b><br><sub>An append-only SQLite table (UPDATE and DELETE are rejected by triggers), a SHA-256 hash chain and content-addressed blobs. Click any event for its payload and hashes.</sub><br><br><img src="docs/images/ledger.png" alt="Ledger: hash-chained events with the chain verified and a contract selected"></td>
<td><b>Agents with contracts, not vibes</b><br><sub>Each role states what it sees, returns, may run and may write, its budget, its gates and its tripwires, plus an industry-practice playbook.</sub><br><br><img src="docs/images/agents.png" alt="Agent roster: per-role contracts, gates, tripwires and playbooks"></td>
</tr>
</table>

## Security model

Least privilege **and** least knowledge, enforced at every layer:

| Layer | Control |
|---|---|
| **Process** | A fresh git worktree per stage, from a factory-owned mirror. Read-only stages get a detached checkout. |
| **Permissions** | Each role's contract compiles to the driver's own flags (`--tools`, `--allowedTools`/`--disallowedTools`, `--deny-tool`, `--permission-mode dontAsk`). No MCP servers, no slash commands, no web. |
| **Environment** | An allow-listed, scrubbed environment. No VCS, cloud or registry tokens reach an agent. A per-stage canary token is planted to catch dumps. |
| **Knowledge** | The context builder passes only the inputs the contract declares, and records what it withheld. |
| **Hand-offs** | 12 gates: schema, scope, protected paths, tests-only, tests-red, tests-green, tests-unmodified, diff budget, secret scan, review, security, chain integrity. |
| **Tripwires** | Canary leak, decoy access, tool violation (with compound-shell smuggling detection), scope breach, protected path, source tamper, injection markers, budget exceeded, ledger integrity. |
| **Network** | Loopback-only server, a DNS-rebinding guard, a per-boot token for every mutating request and a strict CSP. |

Honest limits, such as the Docker egress sandbox still being on the roadmap, are spelled out in [SECURITY.md](docs/SECURITY.md#residual-risks-be-honest).

## Bring your own agent

| Driver | Login | Notes |
|---|---|---|
| **Claude Code** | `claude auth login` (enterprise SSO) | Structured output via `--json-schema`, per-stage budget cap with `--max-budget-usd` |
| **GitHub Copilot CLI** | `copilot login` (enterprise SSO) | Tool rules via `--allow-tool` / `--deny-tool`, credit cap per stage |
| **mock** | none | Deterministic simulation for demos, tests and CI. Includes the breakout drill. |

Mix them per role in `factory.config.json`. For example, Claude Code for security reviews and Copilot for code review:

```json
{
  "drivers": { "default": "manifest", "perRole": { "security": "claude-code", "reviewer": "copilot" } },
  "budgets": { "maxChangedLines": 200, "maxFiles": 8 },
  "pipeline": { "maxParallelSlices": 2, "planApprovalFrom": "M", "prApproval": true },
  "integration": { "push": false, "openPr": "draft", "branchPrefix": "factory/" },
  "telemetry": { "otlpEndpoint": "http://127.0.0.1:4318" }
}
```

Every key is optional. Telemetry is OpenTelemetry-shaped and can be exported to any OTLP/HTTP collector.

## Supported repositories

| Stack | Detected by | Install (run by the factory, never by agents) | Tests | Agents write tests in |
|---|---|---|---|---|
| npm | `package.json` (+ `package-lock.json`) | `npm ci --ignore-scripts`, or `npm install --ignore-scripts` without a lockfile | `npm test` | `test/`, `tests/`, `*.test.*`, `*.spec.*`, `__tests__/` |
| pnpm / yarn / bun | their lockfile | frozen-lockfile install, scripts disabled | `<pm> test` | as npm |
| Rust | `Cargo.toml` | `cargo fetch` (`--locked` when `Cargo.lock` is committed) | `cargo test` | `tests/` (integration tests, per crate in a workspace) |
| Python, Go, Java | `pyproject.toml`, `go.mod`, `pom.xml` | none | `pytest`, `go test ./...`, `mvn test` | as npm |

Workspaces (npm/pnpm/bun, Cargo) scope the developer to each member's `src/`. Dependency folders,
`target/` and generated lockfiles never end up in a branch. Everything is overridable per repo in the manifest.
Add repos any time from **Setup → Repositories**. Details are in [docs/STACKS.md](docs/STACKS.md).
To try a stack, create a demo repo with `bash scripts/make-demo-repo.sh <dest> [node|npm-deps|rust]`.

## Status

lightsOff is an **early alpha**, and we'd rather tell you exactly where it stands than oversell it:

* ✅ **Solid:** the ledger, contracts, gates, tripwires, worktree isolation, the dashboard and the full pipeline with the mock driver (end-to-end tests on real git, npm and cargo).
* 🟡 **Partly proven:** stages with real Claude Code. The Copilot driver and the push/PR path haven't had a live end-to-end run yet.
* 🔜 **Next:** a Docker egress-proxy sandbox, pluggable scanners (gitleaks, osv-scanner, Trivy), resumable runs, signed ledger checkpoints and a public benchmark of yield, mutation score, containment and cost per merged PR.

**Use it today** on small, well-tested repos for XS/S changes, and review the branch before merging.
**Not yet** for untrusted code or unattended runs. See the [Roadmap](docs/ROADMAP.md) and the [Test plan](docs/TEST-PLAN.md).

## Contributing

Contributions are very welcome, especially:

* **Drivers:** more coding agents behind the same contract interface (`src/drivers/`).
* **Stacks:** detection, install and red/green signatures for more languages (`src/sandbox/workspace.ts`, `src/safety/gates.ts`).
* **Scanners and tripwires:** new breakout detectors and security scanners (`src/safety/`).
* **Red-team drills:** attacks the factory should catch, as reproducible tests ([TEST-PLAN.md](docs/TEST-PLAN.md#3-red-team-drills-real-models)).

```bash
pnpm test             # unit + end-to-end (mock driver, real git worktrees)
pnpm typecheck        # backend + web
pnpm check:licenses   # dependency license policy (see below)
pnpm dev              # server with --watch;  pnpm dev:web for Vite HMR on :5317
```

<details>
<summary><b>Repository layout</b></summary>

```
src/core       ledger · blobs · hashing · config · telemetry · projections · process lock
src/contracts  contracts · zod output schemas · role registry · playbooks
src/drivers    claude-code · copilot · mock
src/sandbox    mirrors/worktrees · scrubbed env · bounded exec · stack detection
src/safety     gates · tripwires · scanners
src/agents     runtime · context · analyst · supervisor · pipeline · auditor · orchestrator
src/server     http API + SSE
web/           React dashboard
docs/          architecture · agents · security · stacks · roadmap · test plan
```

</details>

<details>
<summary><b>Running more than one factory</b></summary>

Only one lightsOff process can use a factory home (`.factory/`) at a time. A second `pnpm start` exits
with a message instead of sharing the ledger. Set `FACTORY_HOME` and `FACTORY_PORT` to run a separate instance.

</details>

## License

lightsOff is dual-licensed under either of

* [MIT license](LICENSE-MIT), or
* [Apache License, Version 2.0](LICENSE-APACHE)

at your option.

**Dependency policy.** Everything lightsOff runs or ships is MIT or Apache-2.0: the only runtime dependency is
`zod` (MIT), and the dashboard bundles React (MIT). Every direct dependency is MIT or Apache-2.0.
A few build-only packages pulled in by Vite use other permissive licenses (ISC, BSD-3-Clause, and MPL-2.0 for
`lightningcss`). They never run in the factory and are never bundled. `pnpm check:licenses` enforces this policy.

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in lightsOff by you
shall be dual-licensed as above, without any additional terms or conditions.

<div align="center"><br><sub>Built for teams who want to delegate to AI agents <i>and</i> sleep at night.</sub></div>
