# Supported repositories

What the Analyst detects when you add a repository, and how the factory installs, tests and scopes
it. Every value can be overridden per repo in the manifest (`testCommand`, `testFileCommand`,
`installCommand`, `sourceGlobs`, `testGlobs`). Detection lives in `detectProfile` in `src/sandbox/workspace.ts`.

| Stack | Detected by | Install (run by the factory, never by agents) | Tests | Agents write tests in |
|---|---|---|---|---|
| npm | `package.json` (+ `package-lock.json`) | `npm ci --ignore-scripts`, or `npm install --ignore-scripts --no-audit --no-fund` without a lockfile | `npm test` | `test/`, `tests/`, `*.test.*`, `*.spec.*`, `__tests__/` |
| pnpm | `pnpm-lock.yaml` | `pnpm install --frozen-lockfile --ignore-scripts` | `pnpm test` | as npm |
| yarn | `yarn.lock` | `yarn install --frozen-lockfile --ignore-scripts` (classic) or `--immutable --mode=skip-build` (Berry) | `yarn test` | as npm |
| Bun | `bun.lock` / `bun.lockb` | `bun install --frozen-lockfile --ignore-scripts` | `bun run test`, or `bun test` | as npm |
| Rust | `Cargo.toml` | `cargo fetch` (`--locked` when `Cargo.lock` is committed) | `cargo test` | `tests/` (integration tests, per crate in a workspace) |
| Python, Go, Java | `pyproject.toml`, `go.mod`, `pom.xml` | none | `pytest`, `go test ./...`, `mvn test` | as npm |

## Behaviour common to all stacks

* **A green baseline is required.** Verification installs and runs the tests on a clean checkout
  of the default branch. If install fails, the test run is skipped and the install output is shown.
* **One test file at a time.** With a `testFileCommand` such as `node --test {file}`, the test engineer
  and developer iterate on one file and run the full suite once, at the end. The red and green gates
  always run `testCommand`. It is detected only for Node repos whose `test` script is plainly
  `node --test ...` with no `pretest` script; set it in the manifest for anything else (plain words, with
  `{file}` once). `{file}` is one repo-relative path that matches the test globs. The Copilot driver
  can't limit a command's arguments, so its agents aren't offered the command.
* **Source scope.** The developer may write only where source lives: top-level `src/`, `lib/`,
  `app/`, `pkg/`, `internal/`, plus each workspace member's `src/` (e.g. `packages/*/src/**`,
  `crates/*/src/**`). Only a repo with no conventional layout falls back to everything.
* **Nothing generated reaches a branch.** The factory's mirror excludes `node_modules/`, `/target/`
  and an uncommitted `/Cargo.lock`, even when the repo's `.gitignore` doesn't.
* **Least privilege.** Install and test commands get a scrubbed environment: paths and toolchain
  locations (`CARGO_HOME`, `RUSTUP_HOME`, `RUSTUP_TOOLCHAIN`) only, no tokens.

## Rust specifics

* **Shared build cache.** The factory's own Rust builds (verification and gate test runs) share one
  target directory per repo under `.factory/cache/<repo>/`, so dependencies compile once. Cargo locks
  it, so parallel slices take turns. Agents' own `cargo` runs stay in their worktree.
* **The tests-red gate reads rustc errors.**
  * Unresolved names or imports (`E0425`, `E0432`, …) count as "not implemented yet".
  * A panic in a new test counts as an assertion failure.
  * Parse errors are rejected, and so are crates the repo doesn't depend on (`unlinked crate`).
* **Limitation.** Tests are integration tests under `tests/`, so only the public API can be tested
  first. Unit tests inside source files (`#[cfg(test)]`) aren't supported.

## Proof

* `test/stacks.e2e.test.ts` runs the full mock pipeline on:
  * an npm repo with a committed lockfile and a real installed dependency;
  * a Rust crate with real `cargo`.
  Both check that the branch contains only the expected files. The Rust test is skipped when
  `cargo` isn't installed.
* `test/profile.test.ts` and `test/red-gate.test.ts` cover detection and the Rust gate rules.
* Demo repos for each stack: `bash scripts/make-demo-repo.sh <dest> [node|npm-deps|rust]`. The script
  only ever replaces a folder it created.
