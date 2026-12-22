# Contributing to lightsOff

Thanks for helping. lightsOff is an early alpha, so bug reports from real repos are as useful as code.

**Found a security problem?** Report it [privately](docs/SECURITY.md#reporting-a-vulnerability), not in an issue.

## Set up

You need Node ≥ 24, pnpm ≥ 10 and git. The Rust end-to-end tests also use `cargo`.

```bash
git clone https://github.com/daneb/lightsOff.git && cd lightsOff
pnpm run setup    # install, build the dashboard, create the demo repo
pnpm start        # http://127.0.0.1:7431
```

Everything can be developed with the `mock` driver: no API key and no cost. Set `FACTORY_HOME` and
`FACTORY_PORT` to try a change without touching your own factory. Run `pnpm build:web` after changing
`web/`, because a server restart doesn't rebuild the dashboard.

## Before you open a PR

```bash
pnpm typecheck
pnpm test
pnpm check:licenses
```

* **Start with a failing test.** The factory holds its agents to this, and we hold ourselves to it.
* **Keep it small.** One purpose per PR, ideally under 200 changed lines. Open an issue first for anything larger.
* **Take extra care in `src/safety`, `src/contracts`, `src/sandbox`, `src/drivers`, `src/core/ledger.ts` and
  `scripts/`.** This code constrains the agents, so agents may not change it. A change that loosens a gate, contract or tripwire
  needs its reason in the PR description and a test of what it must still catch.
* **Avoid new dependencies.** Anything direct or shipped must be MIT or Apache-2.0.
* **Say if AI wrote it.** AI-assisted PRs are welcome. You are responsible for having read and tested them.
* **Never include** real credentials, private code, or a `.factory/` folder.

## Reporting a bug

Include your OS, Node and pnpm versions, the commit, the driver, and the failing stage, gate or tripwire
from the Run page. Check for private code and paths before pasting ledger events or screenshots.

## License

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in lightsOff
by you shall be dual-licensed under [MIT](LICENSE-MIT) and [Apache-2.0](LICENSE-APACHE), without any
additional terms or conditions.
