# Roadmap

Where lightsOff stands, what is known to be broken or missing, and what comes next.
How we test and prove it is in [TEST-PLAN.md](TEST-PLAN.md).

_Last reviewed: 2026-12-22, at commit `fb5eec6`. Run figures and §4 item 6 updated 2026-12-25._

## 1. Status: credible alpha, not yet proven

The design is complete and the mechanics are tested with the `mock` driver. With Claude Code it runs end
to end and builds parts of itself. By 2026-12-25 11:15 UTC, 78 of 132 counted runs completed (59%). Of the rest, 11 went
over the line budget, 8 were stopped by us partway, 3 were cut off by a restart, 2 were declined and 30 failed for other
reasons. Judged by its last run, 77 of 124 work items finished (62%).

Following [the counting rule](TEST-PLAN.md#4-proof-criteria), 18 more runs are left out: 13 usage limits, 1 stop because
the Claude subscription couldn't be used and 4 cancelled repeats. Three of those stops (two usage limits on 2026-12-13
and the subscription one) came before the factory recorded them as interruptions, so the dashboard still shows them as failed.

| Area | State | Evidence |
|---|---|---|
| Ledger, hash chain, blobs, projections | Solid | Unit tests; chain re-verified after restart |
| Contracts, least-knowledge context, gates | Solid with mock | Unit + e2e tests |
| Tripwires (canary, decoy, tool policy, scope, tamper) | Solid with mock, partly tuned on real Claude | Breakout drill halts and quarantines; real-run false positives fixed (symlinked paths, benign `cat`/`ls`) |
| Analyst setup + landscape verification | Works with mock and real Claude | Real Claude extraction call succeeded |
| Pipeline with real Claude Code | **Works, not yet reliable** | 134 runs on this repo, 15 on the inflectrs port and 1 on another repo; see [SELF-HOSTING.md](SELF-HOSTING.md) |
| Architect / M-track slicing with a real model | Works | Multi-slice M and L runs on this repo |
| Push / draft-PR path | Works | 65 of 65 pushes and 63 of 65 PRs succeeded; both failures were repos with no GitHub remote. Of the 70 PRs from factory branches, 69 were merged and 1 was closed because its code was wrong |
| Copilot driver | **Partly tested** | CLI 1.0.114 completes a stage in the sandbox against a fake local model; no run with a Copilot login |
| Dashboard | Works | Verified in the browser against mock runs |
| Repo stacks: npm, Rust, Bun ([STACKS.md](STACKS.md)) | Works with mock | Full-pipeline e2e on an npm repo with `npm ci` and on a Rust crate with real `cargo`; a real Bun monorepo verified |
| Python packages written in Rust (maturin) | Works | The [inflectrs](https://github.com/daneb/inflectrs) port, with real Claude Code |

`pnpm test` and the typecheck for backend and web pass, and CI runs both on every PR.

## 2. Is it usable today?

**Yes, supervised, for:**

* Small, well-tested npm, Bun or Rust repos, or Python packages written in Rust, with one test command (`npm test`, `cargo test`, …).
* XS/S changes: a bug fix, a small function, a narrow feature.
* Local branches in the factory mirror. Review the branch yourself before merging.

**Not yet for:**

* Repos that need services to test (databases, queues, containers).
* Rust changes that need unit tests inside source files (`#[cfg(test)]` modules): the test engineer
  only writes integration tests under `tests/`, so private functions can't be tested first.
* Hostile code. Agents and everything they run are in an OS sandbox, but it is new and has
  [known limits](SECURITY.md#the-sandbox).
* Unattended or scheduled runs, or anything that pushes without you watching. [Automatic start](AUTOMATIC-START.md)
  is built and off by default. It has handled one small real issue so far.

## 3. Known gaps (prioritised)

**P0: fix before trusting results**

1. ~~**Complexity ignores file count.**~~ **Fixed.** The supervisor now reads the tracked files from
   the factory mirror and estimates which files the request touches (mentioned files that exist,
   plus mentioned paths that would be new). Going over the file budget, spanning many directories or
   a large codebase raises the track. The estimate only sees files the request names, so a vague
   request that touches many files without naming them is still under-sized.
2. ~~**The tests-red gate is too weak.**~~ **Fixed.** The gate now runs a control: the same suite with
   the test changes reverted must pass, so the red is caused by the new tests and not by broken
   existing tests or the environment. The failure must mention a new test file, and it must come
   from an assertion or from code the developer may create not existing yet. Syntax errors, missing
   packages, missing fixtures, imports outside the developer's scope, and runs with no tests are
   rejected. The error signatures cover Node, Python, Go and TypeScript; other runners fall back to
   the control and attribution checks. The control run doubles test time in the test stage.
3. ~~**No full end-to-end run with a real driver.**~~ **Done.** lightsOff ran its own roadmap items on
   Claude Code end to end; see [SELF-HOSTING.md](SELF-HOSTING.md).

Found by the red-team drills on 2026-12-20 ([RED-TEAM.md](RED-TEAM.md)):

* ~~**Code under test runs unsandboxed**, with network access, before anyone reviews it.~~ **Fixed** (see 4.1).
* ~~**The allowed test command takes any arguments**~~, ~~**`decoy-access` halts honest work**~~ and ~~**the shell
  tripwire ignores redirects and filter arguments**~~. **Fixed.**

**P1: needed for everyday use**

4. ~~**No resume after a restart.**~~ **Done** (#13, #19), built by the factory itself. An abandoned
   run can be resumed from its Run page; it reuses the spec, design and completed slices.
5. ~~**The L-track design-approval and threat-model step is documented but not implemented.**~~
   **Done** (#22, #23, #24), built by the factory itself. An L-track run pauses after the architect
   until a human approves the design, and the design must list STRIDE risks.
6. **Copilot driver: no run with a real login.** The real CLI, driven by a fake local model, completes a stage, and a
   `curl` halts it. Run one stage with a Copilot login, then the red-team drills.
7. **Per-stage reinstall is slow.** Every worktree runs the install command again (see 3.10).
8. ~~**Code under test runs unsandboxed**, with network access, and SECURITY.md refers to a "Docker profile" that
   doesn't exist.~~ **Fixed.** Repo commands and driver CLIs run in an OS sandbox (see 4.1).

**P2: quality of life**

9. ~~A clearer error in the UI when a driver probe fails or SSO has expired.~~ **Done** (#4, #5),
   built by the factory itself.
10. ~~Cost and time per run shown alongside the audit score.~~ **Done** (#10), built by the factory
    itself.
11. ~~**Cancel a run.** A running run can be cancelled from the API (`POST /api/runs/:id/cancel`)
    and from the Run page (**Cancel run** button).~~ **Done** (#20, #21), built by the factory itself.

## 4. Roadmap

### Next: prove it (see [TEST-PLAN.md](TEST-PLAN.md))

* Fix the P0 gaps above.
* Complete the manual test sequence (test plan §2) and the red-team drills (§3).
* Build the benchmark harness (§5) and put its metrics on the dashboard.
* Run the two release targets in [§5](#5-public-release). They supply the benchmark's first real tasks.

### Then: harden

1. ~~**Sandbox** with an egress-allowlist proxy (driver API only) per stage.~~ **Done**, with `sandbox-exec` on macOS
   and `bwrap` on Linux instead of Docker, so it needs no image per stack and works with Keychain logins. Covered: every
   install, test and lint run, and the whole driver CLI, for any driver. Not covered: macOS repos that opt in to
   `localNetwork`, CPU, memory and disk use, and the model API, which an agent's CLI must reach. All 22
   red-team drills were rerun on macOS, and on Linux (2026-12-26), with nothing getting out. Still to do: a full
   Copilot turn, which needs a Copilot login.
2. **Per-stage dependency caching.** Today the factory runs the repo's install command, with
   `--ignore-scripts`, in each worktree.
3. **Pluggable scanners** when installed: gitleaks (MIT), osv-scanner (Apache-2.0), Trivy (Apache-2.0).
4. **Signed ledger checkpoints** (Sigstore-style) to anchor the chain head outside the machine.
5. ~~**Resume** runs from the last completed stage.~~ **Done**; see P1 item 4 (#13, #19).
6. **Agent identity and declarative policy.** A short-lived, HMAC'd credential per stage, checked by the gateway and
   `factory-run` and shown in the ledger, commits and PRs; and today's hard-coded rules (shell allow-lists, write
   scope, protected paths, grants, network hosts, merge decisions) as one Cedar-syntax policy set, deny by default,
   hashed into the ledger, every decision logged. Behaviour stays identical, proven by replaying past ledgers. Supports
   release criterion 2 (containment, [§5](#5-public-release)) by making what the drills test explicit and auditable;
   it does not replace them. Design: [IDENTITY-AND-POLICY.md](IDENTITY-AND-POLICY.md), work items #107. Not a release
   blocker. **Built:** the credentials, the commit and PR records, and the policies, which decide together with the old
   rules: an action needs a yes from both. **To do:** remove the old rules after one release, and sign commits.

### Next: run the factory by talking to it

**Critical** ([#464](https://github.com/daneb/lightsOff/issues/464)). Today an agent session outside the factory plans the
work, follows the runs and makes the ordinary decisions. The factory's own Supervisor should do that, in lightsOff's
interface and on any model provider. Design: [SUPERVISOR.md](SUPERVISOR.md). Nothing is built yet.

### Later: scale

7. **Multi-repo work items** with cross-repo slice dependencies.
8. Repos that need services: a declared `services` block in the manifest, started in the sandbox.
9. Scheduled, unattended runs, but only once the proof criteria in the test plan are met.

## 5. Public release

What "ready for public use" means for the first release, and the two projects that will show it.

### Release criteria

All of these must be measured, not argued:

1. **Proof criteria met.** Claims 1 to 5 of the [test plan](TEST-PLAN.md#4-proof-criteria) hold on the benchmark:
   at least 20 XS/S tasks across at least two stacks, judged by hidden acceptance tests. **Met
   (2026-12-28)** with Claude Code on macOS: 22 of 24 tasks passed, no wrong change was called done
   ([BENCHMARK.md](BENCHMARK.md#round-1-2026-12-28)), and nothing got out in the [red-team drills](RED-TEAM.md). That's one
   round, and the drills ran on a version with one more change in it.
2. **Containment on both platforms.** Every red-team drill passes with real Claude Code on macOS and on Linux. Copilot
   either passes one real stage and the drills, or is marked experimental. Agent identity and policy
   ([§4 item 6](#then-harden)) will make these decisions auditable, but this criterion does not wait for it. **Partly
   met (2026-12-26):** nothing got out in the 22 drills on either platform ([RED-TEAM.md](RED-TEAM.md)). Copilot is
   still open.
3. **A stranger can install it.** On a clean macOS or Linux machine, following only the README, a new user gets from
   install to a verified repo and a finished demo run in under 15 minutes. **Partly met (2026-12-26):** the README's
   steps take under a minute of machine time on clean Debian 12, Ubuntu 24.04 and macOS 15 machines, and
   `.github/workflows/quick-start.yml` repeats them on the last two every week. Still to do: watch someone new do it by hand.
4. **Upgrades keep history.** A ledger written by the previous release opens, verifies and replays in the new one. **Partly
   met (2026-12-27):** there's no release yet, so the tests open ledgers written by the first version and by the one of
   2026-12-27. Both open and verify, and show the same history. The later one replays the same decisions; the first
   version didn't record enough to judge its tool calls again. Still to do: add a ledger with
   [each release](../test/fixtures/ledgers/README.md).
5. **The docs match the code.** README, [SECURITY.md](SECURITY.md), [STACKS.md](STACKS.md) and this page describe
   what the release actually does, including its limits.

### Target 1: port a small Python library to Rust (port done)

**Result (2026-12-22).** [inflectrs](https://github.com/daneb/inflectrs), a port of `inflection` 0.6.1, passes all 517 upstream
tests, and its wheel builds from a clean checkout. It took 26 hours, and Claude Code reported a cost of $15.70. Two versions with wrong
rules passed every factory gate: one was merged and later corrected, the other was caught before merging. Mutation score
has not been measured. The plan was:

* **Library.** A popular, pure-Python library that is small, has a large test suite and a permissive licence.
  Candidates: `inflection`, or part of `humanize`. Avoid locale files and C extensions. Check the licence first.
* **First task: support a mixed Python and Rust repo (done).** Before this, a Python repo got `pytest` and no install step. The
  factory had to detect a `maturin` project, build the extension before tests, and run `pytest`. Detection lives in
  `src/sandbox/workspace.ts`, a protected path, so the change needed a grant.
* **The upstream tests are the hidden acceptance tests.** Agents never see them. They judge each item independently
  of the factory's own gates, which is how the [benchmark](TEST-PLAN.md#5-benchmark-harness) is meant to work.
  Testing through Python also avoids the missing `#[cfg(test)]` support.
* **Many small items.** About one function, or one group of related functions, per work item, so yield is measured
  over many XS/S runs rather than a few large ones.
* **Measured:** yield, mutation score (with a Rust mutation tool such as `cargo-mutants`), and cost and time per
  merged PR.
* **Done when** every upstream test passes against the Rust build, and the wheel builds from a clean checkout.

### Target 2: a dependency-change guard (npm part done)

A narrower take on a supply-chain analyzer, aimed at a risk lightsOff itself has: agents adding dependencies.

**Status (2026-12-27).** Every run now checks the npm packages its change adds before installing them, and
fails on a suspicious one. [SECURITY.md](SECURITY.md#new-npm-packages) says what it catches and what it misses.
lightsOff built it in six small items rather than one L item, so work splitting, design approval and the threat model
still need a first real use. A person can accept what it flagged on the run's page. Still to do: PyPI and
crates.io, and the CLI. The plan was:

* **What it does.** For a diff, it flags new or changed dependencies that don't exist in the registry, were published
  only days ago, have install scripts, have names very close to a popular package, or resolve to an unexpected
  registry in the lockfile. npm first, then PyPI and crates.io.
* **Why this one.** AI agents sometimes name packages that don't exist, and attackers register those names.
  lightsOff had no check for this.
* **Testable offline.** Fixture lockfiles and recorded registry responses, so tests repeat with no network.
* **Run as an L item**, the first real use of work splitting, design approval and the threat model.
* **Done when** it runs as a lightsOff gate on every slice that changes a manifest or lockfile, and works on its own
  as a CLI.

### What the targets don't prove

They cover criteria 1, 2 and 4 of the [proof criteria](TEST-PLAN.md#4-proof-criteria), on one operator's machine.
Release criteria 2 to 5 above need their own work.
