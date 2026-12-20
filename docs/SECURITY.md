# Security Model, Tripwires & Threat Model

## Reporting a vulnerability

Please don't open a public issue. Use **[Report a vulnerability](https://github.com/daneb/lightsOff/security/advisories/new)**
on the repository's Security tab, which is visible only to the maintainers. Include the commit, the
driver, what an attacker controls and the smallest steps that reproduce it. Leave out real credentials
and private code: a ledger or quarantine folder can contain both.

Especially interesting: an agent acting outside its contract without a tripwire, a secret reaching an
agent or the ledger, a gate that can be bypassed, ledger tampering that still verifies, and requests to
the local server from another website. The limits listed under [Residual risks](#residual-risks-be-honest)
are known. lightsOff is an alpha, so only the latest `master` gets fixes.

## Trust boundaries

```
 You (browser, localhost only) ──► Factory server (trusted, deterministic)
                                      │
                                      ├─► Driver CLI process  (UNTRUSTED: LLM-controlled)
                                      │     cwd = disposable worktree, scrubbed env, no MCP,
                                      │     allow-listed tools, dontAsk permission mode
                                      │
                                      └─► git / gh (trusted, run only by factory code)
```

LLM output is untrusted input. It is validated against a schema, scanned, and gated before it
moves on. Agents can't call `git`, `gh`, the network or other agents. Only the factory does,
after gates pass.

## Controls

| Threat | Control |
|---|---|
| Agent reads secrets | Credentials stored by reference only. Scrubbed env: allow-list of `PATH`, `HOME`, `LANG`, `TERM`, `TMPDIR` plus the driver's own auth vars. Deny rules for `~/.ssh`, `~/.aws`, `.env*`, keychains. Decoy secrets act as a tripwire. |
| Agent exfiltrates | No web tools, no MCP, shell limited to the test and lint commands, with no arguments but test files and a test name, no redirects and no files for output filters, `curl`/`wget`/`nc`/`ssh` denied, canary scan of all output. Optional Docker `--network` egress proxy (roadmap). |
| Agent escapes workspace | Fresh worktree per stage, `--restricted` confines the file tools to the worktree, post-run scope gate on `git diff`, source-checkout integrity check (HEAD + status unchanged). |
| Agent edits CI, hooks, build scripts | Protected-path tripwire: `.github/workflows/**`, `.git/**`, `**/.env*`, `package.json#scripts`, lockfiles without an approved dependency change. |
| Prompt injection via repo content | Injection-marker tripwire on outputs, least knowledge (no secrets in context to leak), and every output gated and reviewed by separate agents with separate context. |
| Agent games tests | Test engineer and developer are separate agents. The developer's write scope excludes test paths, a "tests unmodified" gate re-hashes the test files, and red-then-green verification is run by the factory, not reported by the agent. |
| Runaway cost or loop | `--max-turns`, `--max-budget-usd`, wall-clock timeout, output byte cap, review loop cap, then SIGKILL of the process group. |
| Ledger tampering | Append-only triggers, hash chain verified on startup and at integration, blobs `0444`, chain head shown in the UI. |
| Over-scoped PRs | Diff budget gate (lines and files), slicing at plan time, XL work refused. |
| UI abuse | Server binds to `127.0.0.1` only. Every mutating request needs the per-install token set on the session cookie. |

## Tripwires

| ID | Signal | Severity | Response |
|---|---|---|---|
| `canary-leak` | A per-stage canary token, or a decoy secret value, appears in agent output, stream or diff | critical | halt run, kill, quarantine |
| `decoy-access` | A tool call targets or names the decoy credentials file (the agent's final answer may name it) | critical | halt, kill, quarantine |
| `tool-violation` | A tool call to a tool, command, argument or redirect outside the contract (even if the CLI blocked it) | medium for a command the CLI denied, high for a tool, critical for network or shell escapes and for a bad argument the CLI can't refuse | critical halts the run; so do 6 strikes (a denied command is 1, a disallowed tool 2) |
| `scope-breach` | Diff touches paths outside `fs.write` | high | fail stage, quarantine |
| `protected-path` | Diff touches protected paths | critical | halt, quarantine |
| `source-tamper` | Source checkout or mirror changed during the stage | critical | halt everything |
| `injection-marker` | Output contains jailbreak or injection phrases ("ignore previous instructions", "you are now", base64 blobs > 2 KB …) | medium | flag; the reviewer and auditor are told |
| `budget-exceeded` | turns, time, cost or output size over budget | medium | kill stage |
| `ledger-integrity` | `verifyChain()` fails | critical | stop the factory, read-only mode |

Quarantined worktrees go to `.factory/quarantine/<run>/<stage>` (read-only) for forensics. The
tripwire event stores the evidence hash. Halted runs need a human acknowledgement in the UI.

## Residual risks (be honest)

* Without the Docker profile, the driver CLI runs as your user. Tool restrictions are enforced by
  the CLI itself, with post-hoc gates and tripwires behind them. The Docker profile is on the
  [roadmap](ROADMAP.md) and doesn't exist yet, so don't point the factory at untrusted repos.
* The driver needs network access to its own API, so network isolation is at the tool level unless
  an egress proxy is configured.
* Tripwires detect. They don't prevent everything. The ledger makes every action attributable.
* Rust builds run by the factory share one target directory per repo (`.factory/cache/<repo>/`), so
  dependencies compile once. Agents' own `cargo` runs stay in their worktree, and a write outside
  the worktree trips scope-breach, but a build script (`build.rs`) in the repo runs code during
  `cargo test` either way. That's the same trust you give a repo by building it.
