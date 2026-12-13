# lightsOff: a local dark software factory

You describe intent. A **Supervisor** scopes it, a team of **isolated, least-privilege agents** builds it
test-first in small slices, a **Security** agent vets it, an **Auditor** grades the engagement, and
**every step is an immutable, hash-chained ledger entry**. You watch it live in a dashboard.

```
Analyst ─► verified landscape ─► Supervisor (scope · complexity · plan) ─► per slice:
  spec ─► architect (M+) ─► test-engineer (red) ─► developer (green) ⇄ reviewer ─► security ─► integrate ─► audit
```

* **Drivers:** Claude Code (enterprise SSO), GitHub Copilot CLI (enterprise SSO), or `mock` (no LLM, for demos and tests).
* **Immutable store:** SQLite append-only ledger (UPDATE/DELETE blocked by triggers) + SHA-256 hash chain + content-addressed blobs.
* **Least privilege / least knowledge:** per-role contracts map to CLI permission flags; a context builder passes only declared inputs; fresh worktree, scrubbed env, no MCP, no web per stage.
* **Gates:** schema, scope, protected paths, tests-only, **red → green**, tests-unmodified, diff budget, secret scan, review, security, chain integrity.
* **Tripwires:** canary tokens, decoy credentials, tool-policy violations (weighted strikes), compound-shell smuggling, scope breach, protected paths, source tamper, injection markers, budgets, ledger integrity → kill + quarantine + halt.
* **Telemetry:** OpenTelemetry-shaped spans and events in the ledger, streamed over SSE; optional OTLP/HTTP export.

Read the design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/AGENTS.md](docs/AGENTS.md) (roles, contracts, playbooks) · [docs/SECURITY.md](docs/SECURITY.md) (threat model, tripwires).

## Quick start

Requires Node ≥ 24 (uses built-in TypeScript stripping and `node:sqlite`), pnpm, git.

```bash
pnpm setup        # install, build the UI, create the demo repo at examples/demo-repo
pnpm start        # → http://127.0.0.1:7431
```

1. **Setup**: answer the Analyst. For a no-token demo say `mock`, give `examples/demo-repo`'s absolute path, choose local-only.
   For real work say `Claude Code` (run `claude auth login` first) or `Copilot` (`copilot login`).
2. **Work**: submit a spec with Given/When/Then bullets, or pick *Draft the spec for me*.
   With the mock driver, ask for **slugify** (the bundled demo feature). Add `[simulate-breakout]` to watch the tripwires fire.
3. **Command**: watch agents, gates, tripwires and the ledger in real time. Open a run for contracts, gate evidence and the audit.

Branches are produced in a factory-owned mirror (`.factory/mirrors/…`). Your checkout is never touched.
Pushing and opening draft PRs happens only if the manifest allows it **and** you approve the run.

## Development

```bash
pnpm test         # unit + end-to-end (mock driver, real git worktrees)
pnpm typecheck    # backend + web
pnpm dev          # server with --watch;  pnpm dev:web for Vite HMR on :5317
```

Configuration: copy `factory.config.example.json` to `factory.config.json`. Every key is optional and
overrides the defaults in `src/core/config.ts`. Set `PORT`/`FACTORY_PORT` to change the port.

## Layout

```
src/core       ledger · blobs · hashing · config · telemetry · projections
src/contracts  contracts · zod output schemas · role registry · playbooks
src/drivers    claude-code · copilot · mock
src/sandbox    mirrors/worktrees · scrubbed env · bounded exec
src/safety     gates · tripwires · scanners
src/agents     runtime · context · analyst · supervisor · pipeline · auditor · orchestrator
src/server     http API + SSE
web/           React dashboard
```

Licensed Apache-2.0. Dependencies: zod, react, react-dom, vite, @vitejs/plugin-react (MIT); typescript (Apache-2.0).
