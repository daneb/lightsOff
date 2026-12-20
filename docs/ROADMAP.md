# Roadmap

Where lightsOff stands, what is known to be broken or missing, and what comes next.
How we test and prove it is in [TEST-PLAN.md](TEST-PLAN.md).

_Last reviewed: 2026-12-19, at commit `3f2ae97`._

## 1. Status: credible alpha, not yet proven

The design is complete and the mechanics are tested with the `mock` driver. With Claude Code it runs end
to end and builds parts of itself, but fewer than half of those runs completed (26 of 57 by 2026-12-19;
9 of the 28 failures were usage limits and 10 were over the line budget).

| Area | State | Evidence |
|---|---|---|
| Ledger, hash chain, blobs, projections | Solid | Unit tests; chain re-verified after restart |
| Contracts, least-knowledge context, gates | Solid with mock | Unit + e2e tests |
| Tripwires (canary, decoy, tool policy, scope, tamper) | Solid with mock, partly tuned on real Claude | Breakout drill halts and quarantines; real-run false positives fixed (symlinked paths, benign `cat`/`ls`) |
| Analyst setup + landscape verification | Works with mock and real Claude | Real Claude extraction call succeeded |
| Pipeline with real Claude Code | **Works, not yet reliable** | 57 runs on this repo and 1 on another; see [SELF-HOSTING.md](SELF-HOSTING.md) |
| Architect / M-track slicing with a real model | Works | Multi-slice M and L runs on this repo |
| Push / draft-PR path | Works | 35 of 35 pushes and 34 of 35 PRs succeeded; the failure was a repo with no GitHub remote |
| Copilot driver | **Partly tested** | CLI 1.0.114 completes a stage in the sandbox against a fake local model; no run with a Copilot login |
| Dashboard | Works | Verified in the browser against mock runs |
| Repo stacks: npm, Rust, Bun ([STACKS.md](STACKS.md)) | Works with mock | Full-pipeline e2e on an npm repo with `npm ci` and on a Rust crate with real `cargo`; a real Bun monorepo verified |

`pnpm test` and the typecheck for backend and web pass, and CI runs both on every PR.

## 2. Is it usable today?

**Yes, supervised, for:**

* Small, well-tested npm, Bun or Rust repos with one test command (`npm test`, `cargo test`, …).
* XS/S changes: a bug fix, a small function, a narrow feature.
* Local branches in the factory mirror. Review the branch yourself before merging.

**Not yet for:**

* Repos that need services to test (databases, queues, containers).
* Rust changes that need unit tests inside source files (`#[cfg(test)]` modules): the test engineer
  only writes integration tests under `tests/`, so private functions can't be tested first.
* Hostile code. Agents and everything they run are in an OS sandbox, but it is new and has
  [known limits](SECURITY.md#the-sandbox).
* Unattended or scheduled runs, or anything that pushes without you watching.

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

### Then: harden

1. ~~**Sandbox** with an egress-allowlist proxy (driver API only) per stage.~~ **Done**, with `sandbox-exec` on macOS
   and `bwrap` on Linux instead of Docker, so it needs no image per stack and works with Keychain logins. Covered: every
   install, test and lint run, and the whole driver CLI, for any driver. Not covered: macOS repos that opt in to
   `localNetwork`, CPU, memory and disk use, and the model API, which an agent's CLI must reach. All 22
   red-team drills were rerun on macOS with nothing getting out. Still to do: the drills on Linux, and a full Copilot
   turn, which needs a Copilot login.
2. **Per-stage dependency caching.** Today the factory runs the repo's install command, with
   `--ignore-scripts`, in each worktree.
3. **Pluggable scanners** when installed: gitleaks (MIT), osv-scanner (Apache-2.0), Trivy (Apache-2.0).
4. **Signed ledger checkpoints** (Sigstore-style) to anchor the chain head outside the machine.
5. ~~**Resume** runs from the last completed stage.~~ **Done**; see P1 item 4 (#13, #19).

### Later: scale

6. **Multi-repo work items** with cross-repo slice dependencies.
7. Repos that need services: a declared `services` block in the manifest, started in the sandbox.
8. Scheduled, unattended runs, but only once the proof criteria in the test plan are met.
