<div align="center">

# lightsOff

### The local dark software factory

**Describe the change. Review the pull request.**<br>
A supervised team of AI agents builds it: test-first, least-privilege, in small PRs, with every step on an immutable ledger.

[![CI](https://github.com/daneb/lightsOff/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/daneb/lightsOff/actions/workflows/ci.yml)
[![License: MIT OR Apache-2.0](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-22d3ee)](#license)
[![Node ≥ 24](https://img.shields.io/badge/node-%E2%89%A5%2024-34d399)](#quick-start)
[![Platforms: macOS and Linux](https://img.shields.io/badge/platform-macOS%20%7C%20Linux-a78bfa)](#requirements)
[![Status: alpha](https://img.shields.io/badge/status-alpha-f87171)](#project-status)

[Website](https://daneb.github.io/lightsOff/) · [Quick start](#quick-start) · [How it works](#how-it-works) · [Security](#security) · [Documentation](#documentation) · [Contributing](#contributing)

<img src="docs/images/live-run.png" alt="The lightsOff command dashboard: a run moving through spec, tests, developer, review and security while a rogue agent's run is halted by a tripwire" width="960">

<sub>The dashboard running the built-in demo driver, with no LLM and no cost. The top run moves through the pipeline. The middle one is halted after its agent touches decoy credentials.</sub>

</div>

---

## Overview

A *dark factory* runs with the lights off: no one is on the floor, because the line is trusted to run without them.
lightsOff works towards that for software. You bring the intent and a repository. The factory runs the process a
careful senior team would follow, and enforces it with code rather than prompts.

> [!IMPORTANT]
> lightsOff is an **early alpha**. About four in ten of its real runs don't finish. Use it on small, well-tested
> repositories, stay nearby while it runs, and review what it builds. See [Project status](#project-status).

* **Scoped before it starts.** A Supervisor scores each request, sizes it and asks questions when it is vague. Work that
  is too large comes back as a proposed split.
* **Test-first, and proven.** One agent writes the tests and the factory confirms they fail. Another agent makes them pass
  and can't edit them.
* **Missing tests, for code that already works.** Choose "Tests only" when you submit the work. The factory plants small
  mistakes in the code, and the new tests must catch at least one that today's tests miss. You approve the plan and the merge.
* **Least privilege.** Every agent works in a throwaway worktree, under a contract that says what it may read, write
  and run. Agents, and the code they write, run in an operating-system sandbox.
* **Gated by code.** Deterministic gates stand between hand-offs. An agent's word that its work is done is never enough.
* **Watched for breakouts.** Canary tokens, decoy credentials and tool-policy tripwires stop a misbehaving agent,
  quarantine its workspace and halt the run.
* **Accountable.** Every event goes on an append-only, hash-chained ledger. Each commit names the agent, contract and
  policy version behind it.

The factory runs on your machine and works in its own clone, so your checkout is never touched. With the default settings,
nothing is pushed unless you allow it during setup **and** approve the run.

### Why not just run an agent in a terminal?

For exploration, you should. lightsOff is for work you want to *delegate*, where you need the controls you would expect
from a human team.

| | An agent in your terminal | lightsOff |
|---|---|---|
| **Scope** | Whatever you typed | A definition-of-ready score and a complexity track. Vague requests get questions. |
| **Tests** | Optional, often written after | Written first, **proven to fail**, then made to pass by a different agent |
| **Permissions** | Your shell, environment and tokens | A contract per role, a scrubbed environment and an OS sandbox. No MCP servers, no web. |
| **Knowledge** | The whole repo and the chat history | Only the inputs its contract lists. What was withheld is recorded. |
| **Breakouts** | You notice, or you don't | Canaries, decoys and strike limits: kill, quarantine, halt |
| **PR size** | Unbounded | A line and file budget. Larger work is split into small, ordered PRs. |
| **Record** | Scrollback | A tamper-evident ledger of every prompt, contract, output and gate |

## Quick start

The demo uses simulated agents, so it needs no API key and costs nothing. The sandbox, tests and gates around them are real.

### Requirements

* macOS or Linux
* [Node.js](https://nodejs.org) 24 or later, [pnpm](https://pnpm.io) 10 or later, and git
* Linux only: [bubblewrap](https://github.com/containers/bubblewrap) (`sudo apt install bubblewrap`) for the
  [sandbox](docs/SECURITY.md#the-sandbox). Ubuntu 24.04 blocks it until you turn on the AppArmor profile Ubuntu ships for it:

  ```bash
  sudo apt install bubblewrap apparmor-profiles
  sudo ln -s /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/
  sudo systemctl reload apparmor
  ```

### Install and run

```bash
git clone https://github.com/daneb/lightsOff.git && cd lightsOff
pnpm run setup    # install, build the dashboard, create a demo repo at examples/demo-repo
pnpm start        # → http://127.0.0.1:7431
```

1. **Set up.** Open the dashboard and answer the Analyst. Say `mock` to use the simulated agents, give the absolute path of
   `examples/demo-repo`, choose local-only and accept the default guard rails.
2. **Submit work.** On the **Work** page, paste this request. It states a purpose, testable criteria and non-goals. Without
   those, the Supervisor asks for them instead of starting.

   ```text
   Add a slugify(text) function so consumers stop re-implementing URL slugs.

   - Given "Hello World" when slugify is called then it returns "hello-world"
   - Given a non-string when slugify is called then it throws a TypeError

   Non-goals: transliteration. Constraint: no new dependencies.
   ```

3. **Watch it run.** On the **Command** page, the agents work, the gates turn green and the ledger fills up.
4. **Stage a breakout.** Paste the request again with `[simulate-breakout]` on a new line at the end, and watch a tripwire
   catch a rogue agent.

The simulated agents can only build this one feature. For real work, connect a real agent.

### Use a real agent

Run `claude auth login`, then tell the Analyst to switch to Claude Code. Runs use your own Claude plan or API quota, with
a spending cap per stage. If you reach a usage limit, the factory holds the queue and carries on when the limit resets.

To use another model provider, or a model on your own machine, [use Pi](#use-pi-with-any-provider-or-a-local-model) instead.

### Use Pi with any provider or a local model

[Pi](https://pi.dev) is an open-source coding agent that works with many model providers. It runs on macOS and Linux, and
lightsOff puts it in the same sandbox as the others. This is experimental: we have tested it with Pi 1.12.0 and a stand-in
model, but not yet with a real provider.

1. **Install Pi** and the two search programs it uses:

   ```bash
   npm install -g --ignore-scripts @earendil-works/pi-coding-agent
   ```

   On macOS:

   ```bash
   brew install ripgrep fd
   ```

   On Ubuntu or Debian:

   ```bash
   sudo apt install ripgrep fd-find
   ```

2. **Give Pi a model.** Do one of these:

   * **A provider's API key.** Run `pi`, type `/login`, pick the provider and choose to sign in with an API key. Signing in
     with an account, such as a ChatGPT or Copilot plan, doesn't work in lightsOff yet. Nor does a key that Pi reads from an
     environment variable or a command.
   * **A local model**, for example in Ollama. Add it to `~/.pi/agent/models.json`:

     ```json
     {
       "providers": {
         "ollama": {
           "baseUrl": "http://localhost:11434/v1",
           "api": "openai-completions",
           "apiKey": "ollama",
           "models": [{ "id": "qwen2.5-coder:7b" }]
         }
       }
     }
     ```

3. **Name the model** in `factory.config.json`, in the lightsOff folder, as `provider/model`. `pi --list-models` lists the
   names. Then restart lightsOff.

   ```json
   { "drivers": { "pi": { "model": "ollama/qwen2.5-coder:7b" } } }
   ```

4. **Tell the Analyst** to switch to Pi. It checks the program, the model's name and the key, and says what to fix.

An agent can reach only its provider's address. lightsOff knows the addresses of Anthropic, DeepSeek, Google, Groq, Mistral,
OpenAI, OpenRouter and xAI. For any other provider, set its `baseUrl` in `models.json`, as above. Small local models often
can't follow the pipeline's instructions, so start with a small task.

### Start issues automatically

The factory can also start GitHub issues that you label, by itself. This is new and off by default: see
[Automatic start](docs/AUTOMATIC-START.md).

## How it works

```mermaid
flowchart LR
    you([You]) -->|request, spec or GitHub issue| sup
    subgraph setup [Once per repo]
      an[Analyst] -->|probes: login · access · clone · green baseline| land[(Verified landscape)]
    end
    land --> sup[Supervisor<br/>scope · complexity · plan]
    sup -->|questions, plan approval| you
    sup -->|dispatch| slice
    subgraph slice [Per slice, each stage in a fresh worktree]
      direction LR
      spec[Spec] --> arch[Architect<br/>M and L only] --> test[Tests<br/>must fail] --> dev[Developer<br/>must pass] <--> rev[Reviewer] --> secu[Security<br/>scanners + STRIDE]
    end
    slice --> integ[Integrate<br/>branch · PR on approval] --> aud[Auditor]
    slice -. every event .-> ledger[(Hash-chained ledger)]
    aud -. report .-> ledger
```

The Supervisor puts each request on a track, which sets how much process it gets:

| Track | When | What runs |
|---|---|---|
| **XS / S** | Small, low-risk change | spec → tests → developer ⇄ reviewer → security → integrate → audit |
| **M** | Risk domains, many files or many criteria | adds an **architect** (decision record, interfaces, slicing) and **your approval of the plan** |
| **L** | Larger or riskier still | adds a threat model and **your approval of the design** |
| **XL** | Too big to ship safely as one change | not run. The architect proposes a split into smaller work items for you to approve. |

You can cancel a run at any time. One cut off by a restart or a usage limit can be resumed, and keeps the slices it had finished.

### Working with GitHub

For repositories hosted on GitHub, using your own `gh` login:

* **Start from an issue.** Give an issue number or URL. The factory comments on the issue with the resulting PR, and says why
  if a person has to review it.
* **Triage the backlog.** The Backlog page lists open issues, and can label them with a type, priority and size.
* **Traceable PRs.** Each PR lists the stages that built it, with their identities, contracts and ledger ranges.
* **Automatic merge for low-risk work.** A PR merges itself once CI passes, without your approval, but **only** if it came from a
  collaborator's issue, is a single XS or S slice, and touched no protected or critical path, tripped nothing and had no
  security finding. A repository without CI never auto-merges.
* **Follow-ups are filed as issues.** Minor findings that didn't block a run become GitHub issues.

The last two are on by default. To turn them off for a repository, see [Configuration](#configuration).

## A tour of the dashboard

<table>
<tr>
<td width="50%"><b>Every stage, contract and gate, with evidence</b><br><sub>Tests fail because the implementation doesn't exist yet, then pass. The developer left them unmodified. The diff is within budget, and the auditor scores the run.</sub><br><br><img src="docs/images/run.png" alt="Run detail: stages with contracts, gate results, tool calls and the audit score"></td>
<td width="50%"><b>Breakouts are stopped, not just logged</b><br><sub>A rogue developer agent reads decoy credentials and tries to send them out. A critical tripwire kills it, quarantines the workspace and halts the run. The run is still audited.</sub><br><br><img src="docs/images/tripwire.png" alt="Halted run: decoy-access tripwire, quarantined workspace and audit findings"></td>
</tr>
<tr>
<td><b>A Supervisor that asks first</b><br><sub>Vague work isn't dispatched. It gets a readiness score and precise questions, or the Spec Writer drafts acceptance criteria for you to accept.</sub><br><br><img src="docs/images/supervisor.png" alt="Supervisor scoring a vague request 30/100 and asking for acceptance criteria"></td>
<td><b>An environment that is proven first</b><br><sub>Repo access, a clean clone, stack detection and a green baseline, before any agent touches code. A pasted secret is redacted before it reaches the ledger.</sub><br><br><img src="docs/images/setup.png" alt="Setup: Analyst interview, repository list and green probes"></td>
</tr>
<tr>
<td><b>A ledger you can verify</b><br><sub>An append-only SQLite table with a SHA-256 hash chain and content-addressed blobs. Click any event for its payload and hashes.</sub><br><br><img src="docs/images/ledger.png" alt="Ledger: hash-chained events with the chain verified and a contract selected"></td>
<td><b>A contract for every agent</b><br><sub>Each role states what it sees, returns, may run and may write, with its budget, gates, tripwires and playbook.</sub><br><br><img src="docs/images/agents.png" alt="Agent roster: per-role contracts, gates, tripwires and playbooks"></td>
</tr>
</table>

## Security

Agent output is treated as untrusted input. The controls are layered, so one failing doesn't open the rest:

| Layer | Control |
|---|---|
| **Sandbox** | `sandbox-exec` on macOS and bubblewrap on Linux. An agent reaches only its model's API. The tests it runs have no network, and no files outside the worktree but toolchains. If the sandbox is missing or doesn't hold, nothing runs. |
| **Isolation** | A fresh git worktree per stage, from a clone the factory owns. Read-only stages get a detached checkout. |
| **Permissions** | Each role's contract compiles to the agent CLI's own permission flags. No MCP servers, slash commands or web access. |
| **Identity** | Each agent gets a short-lived credential for its stage, checked whenever it asks the factory to run a command. Its commits name its identity, contract and policy version. |
| **Environment** | An allow-listed environment. No version-control, cloud or registry tokens reach an agent. |
| **Knowledge** | Agents get only the inputs their contract declares, and what was withheld is recorded. |
| **Gates** | 14 in all: schema, scope, protected paths, tests-only, tests-red, mistakes-caught, tests-green, tests-unmodified, lint, diff budget, secret scan, review, security and chain integrity |
| **Tripwires** | 9 in all: canary leak, decoy access, tool violation, scope breach, protected path, source tamper, injection markers, budget exceeded and ledger integrity |
| **Server** | Loopback only, with a DNS-rebinding guard, a token for every mutating request and a strict content security policy |

**Tested by attack.** On 26 December 2026 we ran 22 red-team drills with Claude Code, on macOS and on Linux. Nothing got out,
though each drill ran once per platform and in some the model refused to attack. No drill has been run with Copilot or Pi.
See the [results](docs/RED-TEAM.md).

**Policy as code.** The rules on what agents may touch, run and connect to, and on what may start or merge without you, are
written as [Cedar](https://www.cedarpolicy.com) policies in [`src/safety/policy/`](src/safety/policy). Our evaluator is
tested against the real Cedar engine. For now the older TypeScript rules decide as well: an action needs a yes from both, and
any error counts as a no. See [Agent identity and policy](docs/IDENTITY-AND-POLICY.md).

Known limits are listed in the [security model](docs/SECURITY.md#residual-risks-be-honest). Don't use lightsOff on code you
believe is hostile. To report a vulnerability, please [do it privately](docs/SECURITY.md#reporting-a-vulnerability).

## Supported agents

| Driver | Status | Login | Notes |
|---|---|---|---|
| **Claude Code** | Supported | `claude auth login` | Structured output, and a spending cap per stage |
| **GitHub Copilot CLI** | Experimental | `copilot login` | Tested with the real CLI against a fake local model, but not yet with a Copilot login |
| **[Pi](#use-pi-with-any-provider-or-a-local-model)** | Experimental | An API key, or a local model | Any provider Pi supports. Tested with the real CLI against a stand-in model on macOS and Linux, but not yet with a real provider |
| **mock** | Supported | none | Simulated agents for demos, tests and CI. Includes the breakout drill. |

You can choose a different driver per role.

## Supported repositories

| Stack | Detected by | Tests |
|---|---|---|
| npm, pnpm, Yarn, Bun | `package.json` and the lockfile | the package manager's `test` script |
| Rust | `Cargo.toml` | `cargo test` |
| Python packages written in Rust (maturin) | `Cargo.toml` and `pyproject.toml` | `pytest` |
| Python, Go, Java | `pyproject.toml`, `go.mod`, `pom.xml` | `pytest`, `go test ./...`, `mvn test` |

npm, pnpm, Rust and maturin projects have been through the full pipeline. Yarn and Bun are less tested. Python, Go and
Java are detected, but have no default install step. Every command can be overridden per repository. Tests that need a database or another service aren't
supported yet. See [Supported stacks](docs/STACKS.md).

## Configuration

lightsOff works without a configuration file. To change a default, create `factory.config.json` in the project root:

```json
{
  "drivers": { "default": "manifest", "perRole": { "security": "claude-code" } },
  "budgets": { "maxChangedLines": 200, "maxFiles": 8 },
  "pipeline": { "maxParallelSlices": 2, "planApprovalFrom": "M", "designApprovalFrom": "L", "prApproval": true },
  "autoMerge": { "repos": { "my-repo": false } },
  "issues": { "fileFollowUps": { "my-repo": false } },
  "telemetry": { "otlpEndpoint": "http://127.0.0.1:4318" }
}
```

| Key | What it controls |
|---|---|
| `drivers` | Which agent each role uses. `manifest` means the one you chose during setup. |
| `budgets` | The largest change a slice may make, in lines and files |
| `pipeline` | Parallel slices, and which tracks need your approval |
| `autoMerge`, `issues` | Automatic merging and follow-up issues, by repository id |
| `telemetry` | Export to any OpenTelemetry (OTLP/HTTP) collector. Off by default. |

Every key is optional, and [`src/core/config.ts`](src/core/config.ts) documents them all. Only one process can use a factory
home (`.factory/`) at a time. To run a second instance, set `FACTORY_HOME` and `FACTORY_PORT`.

## Project status

| Area | State |
|---|---|
| Ledger, contracts, gates, tripwires, dashboard | **Solid.** Covered by end-to-end tests on real git, npm and cargo. |
| Real work with Claude Code | **Works, but not yet reliable.** See the figures below. |
| Linux | **Partly proven.** The full test suite runs on Ubuntu for every PR. Nothing got out in the 22 red-team drills there. No real work has been done on it yet. |
| Copilot driver | **Experimental.** Not yet run with a Copilot login. |
| Pi driver | **Experimental.** Not yet run with a real provider. |
| Cedar policies | **Enforcing, next to the older rules.** An action needs a yes from both. |

lightsOff builds parts of itself, and we publish how that goes. By 25 December 2026, 150 real runs had ended:

| Outcome | Runs |
|---|---:|
| Completed | 78 |
| Failed | 30 |
| Went over the line budget | 11 |
| Stopped by us partway | 8 |
| Cut off by a restart | 3 |
| Declined by us at review | 2 |
| **Counted** | **132** |
| Not counted: 13 hit a usage limit, 1 couldn't use our AI subscription, 4 were cancelled repeats | 18 |

That is 59% of counted runs. Judged by its last run, 77 of 124 work items finished. A completed run has passed every check in
the factory, which doesn't prove the code is right. When lightsOff ported a Python library to Rust,
[inflectrs](https://github.com/daneb/inflectrs), the result passed all 517 of the original's tests, which the agents never
saw. Two wrong versions got past the factory's own checks on the way. [Every fault we found is written up](docs/SELF-HOSTING.md).

In its first [benchmark](docs/BENCHMARK.md#round-1-2026-12-28), it got 22 of 24 small tasks right with nobody helping, judged by tests
the agents never saw. The other two runs failed. None was wrongly called done.

**Use it today** for XS and S changes on small, well-tested repositories, and review the result.<br>
**Not yet** for untrusted code or unattended runs.

**Next:** enforcing the Cedar policies, signed commits and ledger checkpoints, and pluggable scanners.
The [roadmap](docs/ROADMAP.md) has the details.

## Documentation

| | |
|---|---|
| [Architecture](docs/ARCHITECTURE.md) | How the parts fit together |
| [Agents](docs/AGENTS.md) | Roles, contracts, gates and playbooks |
| [Security model](docs/SECURITY.md) | Threats, controls, the sandbox and its limits |
| [Agent identity and policy](docs/IDENTITY-AND-POLICY.md) | Stage credentials and the Cedar policies |
| [The Supervisor you talk to](docs/SUPERVISOR.md) | Design, not built: running the factory by talking to it, on any model provider |
| [Supported stacks](docs/STACKS.md) | Detection, install and test commands |
| [Red-team results](docs/RED-TEAM.md) | What we attacked, what held and what didn't |
| [Self-hosting](docs/SELF-HOSTING.md) | What we learned by having lightsOff build itself |
| [Test plan](docs/TEST-PLAN.md) | What counts as proof, and how we measure it |
| [Benchmark](docs/BENCHMARK.md) | How often lightsOff gets a small task right, and how we measure it |
| [Roadmap](docs/ROADMAP.md) | Known gaps and what comes next |

## Contributing

Contributions are welcome, and bug reports from real repositories are as useful as code. Start with
[CONTRIBUTING.md](CONTRIBUTING.md). We would especially like help with:

* **Drivers:** more coding agents behind the same contract interface (`src/drivers/`)
* **Stacks:** detection, install and test signatures for more languages (`src/sandbox/workspace.ts`, `src/safety/gates.ts`)
* **Scanners and tripwires:** new breakout detectors and security scanners (`src/safety/`)
* **Red-team drills:** attacks the factory should catch, as [reproducible tests](docs/TEST-PLAN.md#3-red-team-drills-real-models)

```bash
pnpm test             # unit and end-to-end tests, with the mock driver and real git worktrees
pnpm typecheck        # backend and web
pnpm check:licenses   # dependency license policy
pnpm dev              # server with --watch; pnpm dev:web for the dashboard on :5317
```

Every change to `master` goes through a pull request that has to pass the tests, a license check, a secret scan and a
dependency audit.

<details>
<summary><b>Repository layout</b></summary>

```
src/core       ledger · blobs · hashing · config · telemetry · projections · process lock
src/contracts  contracts · zod output schemas · role registry · playbooks
src/drivers    claude-code · copilot · pi · mock
src/sandbox    mirrors/worktrees · OS sandbox · egress proxy · stage credentials · stack detection
src/safety     gates · tripwires · scanners · merge policy · Cedar policies and evaluator
src/agents     runtime · context · analyst · supervisor · pipeline · auditor · orchestrator · GitHub issues
src/server     HTTP API + SSE
web/           React dashboard
scripts/       red-team drills · ledger replay · license check
docs/          the documentation listed above
```

</details>

## License

lightsOff is dual-licensed under either of

* [MIT license](LICENSE-MIT), or
* [Apache License, Version 2.0](LICENSE-APACHE)

at your option.

**Dependency policy.** Every direct dependency is MIT or Apache-2.0, and so is everything lightsOff runs or ships: the only
runtime dependency is `zod`, and the dashboard bundles React. A few build-only packages pulled in by Vite use other
permissive licenses (ISC, BSD-3-Clause, and MPL-2.0 for `lightningcss`). They never run in the factory and are never
bundled. `pnpm check:licenses` enforces this policy.

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in lightsOff by you
shall be dual-licensed as above, without any additional terms or conditions.
