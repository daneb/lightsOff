# Ledgers of older versions

Each folder is the ledger one version of lightsOff wrote, named after that version's date and commit.
`test/ledger-upgrade.test.ts` opens every one with today's code. It checks that the chain verifies, that the factory
starts and shows the same history, and that the replay gives the same decisions. The first version didn't record what
the replay needs, so for that one it only checks that the replay reads the ledger.

* `ledger.sql`: the table as that version created it, and its rows. It is text so that it can be reviewed.
* `blobs.json`: the stored files the ledger points to, by hash.
* `expected.json`: the history as that version itself showed it.

The agents are mock agents, so nothing in here came from a model or a real repo.

**Never edit these files to make a test pass.** A failure means that people who upgrade lose history. The one exception
is a safety rule that was changed on purpose: the replay then reports the calls it now judges differently.

## Add one for each release

Use a work folder without `claude` or `copilot` in its path. The paths end up in the ledger, so pick one that says
nothing about you.

```bash
git worktree add /tmp/lightsoff-release <tag>
(cd /tmp/lightsoff-release && pnpm install)
mkdir /tmp/lightsoff-work
GIT_AUTHOR_NAME=demo GIT_AUTHOR_EMAIL=demo@example.com GIT_COMMITTER_NAME=demo GIT_COMMITTER_EMAIL=demo@example.com \
  node test/fixtures/ledgers/make.ts /tmp/lightsoff-release /tmp/lightsoff-work test/fixtures/ledgers/<date>-<commit>
```
