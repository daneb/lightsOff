# Supported repositories

What the Analyst detects when you add a repository, and how the factory installs, tests and scopes
it. Every value can be overridden per repo in the manifest (`testCommand`, `testFileCommand`,
`installCommand`, `sourceGlobs`, `testGlobs`, `localNetwork`). Detection lives in `detectProfile` in `src/sandbox/workspace.ts`.

| Stack | Detected by | Install (run by the factory, never by agents) | Tests | Agents write tests in |
|---|---|---|---|---|
| npm | `package.json` (+ `package-lock.json`) | `npm ci --ignore-scripts`, or `npm install --ignore-scripts --no-audit --no-fund` without a lockfile | `npm test` | `test/`, `tests/`, `*.test.*`, `*.spec.*`, `__tests__/` |
| pnpm | `pnpm-lock.yaml` | `pnpm install --frozen-lockfile --ignore-scripts` | `pnpm test` | as npm |
| yarn | `yarn.lock` | `yarn install --frozen-lockfile --ignore-scripts` (classic) or `--immutable --mode=skip-build` (Berry) | `yarn test` | as npm |
| Bun | `bun.lock` / `bun.lockb` | `bun install --frozen-lockfile --ignore-scripts` | `bun run test`, or `bun test` | as npm |
| Rust | `Cargo.toml` | `cargo fetch` (`--locked` when `Cargo.lock` is committed) | `cargo test` | `tests/` (integration tests, per crate in a workspace) |
| maturin (PyO3) | `Cargo.toml` + `pyproject.toml` with `build-backend = "maturin"` | `uv sync --no-install-project && cargo fetch` (`uv sync --locked` when `uv.lock` is committed, `cargo fetch --locked` when `Cargo.lock` is) | `UV_OFFLINE=1 UV_NO_CACHE=1 CARGO_NET_OFFLINE=true .venv/bin/maturin develop --uv -q && .venv/bin/python -m pytest -q`; lint `cargo clippy` | as npm. Requires `uv` to be installed, with `maturin` a dev dependency |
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
* **Least privilege.** Install and test commands run in the [sandbox](SECURITY.md#the-sandbox) with a scrubbed
  environment and no tokens. Tests have no network, so whatever they need must come from the install command. Go and
  Java repos have none by default: set one, such as `go mod download`, if the repo has dependencies.
* **Own package cache.** Downloads are kept per repo in `.factory/cache/<repo>/home`, not in your home folder. The
  first install of a repo downloads everything once.
* **Tests that start a server** can't connect to it on macOS until the repo has `"localNetwork": true` in the
  manifest. Setup says so when that looks like the reason a baseline fails. It opens every local server to the
  repo's tests, so set it only for repos you trust.

## Rust specifics

* **One build folder per worktree.** The factory's own Rust builds (verification and gate test runs) go to
  `<worktree>.build`, which is deleted with the worktree, so every stage compiles the dependencies again. Cargo
  tells old builds from new by file times, not by folder, so with a shared folder one run could test another's code.
  Agents' own `cargo` runs stay in their worktree.
* **The tests-red gate reads rustc errors.**
  * Unresolved names or imports (`E0425`, `E0432`, …) count as "not implemented yet".
  * A panic in a new test counts as an assertion failure.
  * Parse errors are rejected, and so are crates the repo doesn't depend on (`unlinked crate`).
* **Limitation.** Tests are integration tests under `tests/`, so only the public API can be tested
  first. Unit tests inside source files (`#[cfg(test)]`) aren't supported.

## Proof

* `test/stacks.e2e.test.ts` runs the full mock pipeline on:
  * an npm repo and a Bun repo, each with a committed lockfile and a real installed dependency;
  * a Rust crate with real `cargo`.
  All check that the branch contains only the expected files. The Rust and Bun tests are skipped when
  `cargo` or `bun` isn't installed.
* `test/sandbox.test.ts` shows, without a model, that code under test reaches nothing outside the sandbox.
* `test/profile.test.ts` and `test/red-gate.test.ts` cover detection and the Rust gate rules.
* Demo repos for each stack: `bash scripts/make-demo-repo.sh <dest> [node|npm-deps|bun|rust]`. The script
  only ever replaces a folder it created.
