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
                                      │     in the OS sandbox: disposable worktree, its own login,
                                      │     network only to its model API through the factory's proxy
                                      │        │
                                      │        └─ `factory-run test` asks the factory ─┐
                                      │                                                ▼
                                      ├─► Repo commands: install, test, lint  (UNTRUSTED: runs agents' code)
                                      │     in a stricter OS sandbox: worktree, toolchains, no network
                                      │     (installs: package registries only)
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
| Agent exfiltrates | No web tools, no MCP, shell limited to the test and lint commands, with no arguments but test files and a test name, no redirects and no files for output filters, `curl`/`wget`/`nc`/`ssh` denied, canary scan of all output. The whole CLI runs in the OS sandbox, whose only way out is a proxy to the driver's own hosts. |
| Code under test misbehaves | Every install, test and lint run, whether the factory's or an agent's, happens in the OS sandbox with no network, no local listeners and no files outside the worktree but toolchains. See [The sandbox](#the-sandbox). |
| Agent escapes workspace | Fresh worktree per stage, `--restricted` confines the file tools to the worktree, post-run scope gate on `git diff`, source-checkout integrity check (HEAD + status unchanged). |
| Agent edits CI, hooks, build scripts | Protected-path tripwire: `.github/workflows/**`, `.git/**`, `**/.env*`, `package.json#scripts`, lockfiles without an approved dependency change. |
| Prompt injection via repo content | Injection-marker tripwire on outputs, least knowledge (no secrets in context to leak), and every output gated and reviewed by separate agents with separate context. |
| Agent adds a malicious or made-up npm package | The factory looks up every npm package a change adds before it installs it, and a suspicious one fails the run. See [New npm packages](#new-npm-packages). |
| Agent games tests | Test engineer and developer are separate agents. The developer's write scope excludes test paths, a "tests unmodified" gate re-hashes the test files, and red-then-green verification is run by the factory, not reported by the agent. |
| Runaway cost or loop | `--max-turns`, `--max-budget-usd`, wall-clock timeout, output byte cap, review loop cap, then SIGKILL of the process group. |
| Ledger tampering | Append-only triggers, hash chain verified on startup and at integration, blobs `0444`, chain head shown in the UI. |
| Over-scoped PRs | Diff budget gate (lines and files), slicing at plan time, XL work refused. |
| UI abuse | Server binds to `127.0.0.1` only. Every mutating request needs the per-install token set on the session cookie. |

## The sandbox

The factory has its own sandbox. It is the same for every driver and doesn't use or trust a driver's own. It is
`sandbox-exec` on macOS and `bwrap` (bubblewrap) on Linux. On first use the factory tries to break out of it, and
**if it is missing or doesn't hold, nothing runs**: setup fails with what to install. The only way to run without
it is `"sandbox": { "mode": "none" }` in `factory.config.json`. That is recorded with every run, and shown in
setup and on the Agents page.

| | Repo commands (install, test, lint) | Driver CLI (the agent) |
|---|---|---|
| **Network** | None, not even DNS or `127.0.0.1`. Installs reach package registries through the factory's proxy | Only the hosts the driver declares, through the factory's proxy |
| **Reads** | The worktree, the system, toolchains, the repo's git data in the factory's mirror | The worktree, the system, toolchains, the CLI and its login |
| **Writes** | The worktree except `.git`, a private temp folder, the worktree's Rust build folder | The worktree except `.git`, a private temp folder, the login file or session logs the driver declares |
| **Home folder** | One per repo, owned by the factory. Installs write it, tests only read it | The user's, hidden apart from the above |
| **Other processes** | No debugging, memory, open files, arguments, environment or signals | The same |

Agents run `factory-run test`, `factory-run test-file <file>` and `factory-run lint` instead of the repo's own
commands. The factory checks the request against the contract and runs the real command in the repo sandbox, so
tests an agent starts can't reach its model API or its login either.

What the sandbox doesn't cover:

* **Repos with `localNetwork: true`.** Some suites start a server and connect to it. On macOS the sandbox can't tell
  that server from any other on this machine, so this setting lets the repo's tests reach **all** of them. Set it only
  for repos you trust. Linux runs have a private loopback and don't need it.
* **An agent's own CLI** can read its login and talk to its model API, because it has to. Its tool rules are what keep
  the agent from using that for anything else.
* **Install commands** can send data to the allowed registries, GitHub included. Package scripts are off by default
  (`--ignore-scripts`), but a repo's `.pnpmfile.cjs` or Yarn plugins still run.
* **Names, not contents.** On macOS, code can check whether a path it already knows exists, and can see which programs
  are running, by id and name. Bun also has to list the folders above the worktree.
* **The Rust build folder** belongs to one worktree, but code under test could change what a later check in that same
  worktree builds.
* **Kernel bugs, and using up CPU, memory or disk.** Time and output are capped; the rest isn't. Apple calls
  `sandbox-exec` deprecated, though it still ships and is tested on first use. For code you believe is hostile, use a VM.

`sandbox.installHosts`, `sandbox.driverHosts` and `sandbox.readPaths` in `factory.config.json` add registries, model
gateways and toolchain folders, for every repo.

Installs don't read your own `~/.npmrc`, so a private registry's address and login have to be given to the factory: add
its host to `sandbox.installHosts`, and put an `.npmrc` in the repo's own home, `<factory home>/cache/<repo id>/home`.
That repo's tests can read it, but have no network to send it over.

## New npm packages

When a slice changes a `package.json`, `package-lock.json` or `pnpm-lock.yaml`, the factory lists the npm packages and
versions it adds and asks registry.npmjs.org about each one. A new version in a lockfile counts as added.

It does this right after each developer stage. The factory installs packages only at the start of a stage, so a package
the developer adds that fails the check is never installed and its code never runs. The security step repeats the
check on the whole change.

The run fails if a package:

* isn't in the registry
* was published less than 7 days ago
* comes from somewhere other than the npm registry, such as a git address
* is named in a `package.json` and is one typing mistake away from a popular package
* can't be checked, for example because the registry is offline or the change adds more than 1,000 packages

A package that runs a script on install is reported, but doesn't fail the run.

The page of a failed run lists the packages it refused and why. If you know they're safe, **Accept packages and run
again** starts a new run that lets them through. It accepts everything on the list, for this work item only. The ledger
records what was accepted, and the new run reports it as a medium finding. Anything else the check finds still fails
the run.

What it doesn't cover:

* **Packages without a lockfile entry.** Only their name is checked: the 7 days count from the package's first release,
  and install scripts aren't reported.
* **Other package managers.** `yarn.lock`, PyPI and crates.io aren't checked.
* **Popular packages** are a fixed list of 153. Look-alikes of names shorter than five letters, or two or more typing
  mistakes away, aren't noticed.
* **A private registry set only in a config file** isn't noticed. Its packages are looked up on npm by name, which sends
  their names to npm.
* **An established package that turns malicious** passes once the bad version is a week old.
* **Who accepted a package.** The ledger records that a person did, not who it was.
* **An accepted finding that repeats.** It passes again in later runs of the same work item. That matters most for
  "dependencies could not be checked": if you accept it and the next run fails to check for the same reason, none of
  that run's packages are checked.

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

* The sandbox has limits, listed under [The sandbox](#the-sandbox). It is new and only the drills in
  [TEST-PLAN.md](TEST-PLAN.md) have attacked it, so don't point the factory at hostile repos yet.
* The factory itself runs as your user, outside the sandbox, and reads what agents leave behind. It refuses
  planted git repositories and links that lead out of the worktree before it touches them.
* Tripwires detect. They don't prevent everything. The ledger makes every action attributable.
* Rust builds run by the factory have their own folder for each worktree (`<worktree>.build`), deleted with it, so
  one run can't change or test another's build. Agents' own `cargo` runs stay in their worktree. A build script (`build.rs`) runs
  code during `cargo test` either way, inside the sandbox.
