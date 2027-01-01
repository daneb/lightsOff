# Automatic start: letting lightsOff work through issues

Two parts, and each works without the other: the **picker** starts labelled GitHub issues, and a **background service** keeps
the server running.

**Low-risk work merges without you.** When an issue's pull request is low risk and its CI passes, the factory merges it: track
XS or S, one slice, no path grants, no critical or protected paths, no tripwires and no security findings. Everything else
waits for your review, and so does every change to lightsOff itself. To review every pull request of a repository yourself,
turn automatic merging off for it in `factory.config.json`:

```json
{ "autoMerge": { "repos": { "daneb-inflectrs": false } } }
```

**This is new.** On 29 December 2026 it handled its first real issue, a small bug in
[inflectrs](https://github.com/daneb/inflectrs/pull/46), without anyone's help: it waited for the daily limit, then started,
built, merged and closed the issue in under four minutes, for $0.80. That is one small issue. Pausing, stopping after failures
and carrying on after a restart or sleep are covered by tests or by design, but haven't happened in real use yet, and
[unattended use isn't recommended](ROADMAP.md#2-is-it-usable-today) until the factory is more reliable. Start with one small
repository, a few issues and a low `maxUsdPerDay`, and stay nearby.

## The picker

It is off for every repository until you turn it on in `factory.config.json`, in the root of the checkout. Create the file if
it isn't there. A change takes effect when the server starts again; with the background service, that is
[`bootout`, then `bootstrap`](#update-or-restart-it).

```json
{ "picker": { "repos": { "daneb-inflectrs": true } } }
```

The name is the repository's id on the **Setup** page. Only GitHub repositories count.

| Setting | Default | Meaning |
| --- | --- | --- |
| `repos` | `{}` | Repositories it is on for. Only `true` turns one on. |
| `label` | `"ready"` | An issue starts only with this label. Adding it is your approval. It can't be a label the factory adds itself. |
| `maxUsdPerDay` | `20` | Nothing new starts once the factory has spent this much in 24 hours, work you started yourself included. A run that is going on isn't stopped, so the total can end up higher. |
| `maxWaiting` | `3` | Nothing new starts while this many pull requests, plans and questions wait for you. |
| `maxFailuresInARow` | `2` | It stops after this many failed issues in a row, until you press **Resume** on the Backlog page. |
| `pollMs` | `300000` | Time between looks, from one minute to one day. |

It starts one issue at a time, and each issue once. The issue's author must be an owner, member or collaborator, and an issue
with signs of prompt injection is refused. The **Backlog** page shows what it is doing and why it waits, and
has a button to pause it.

**Label only issues that say how to tell when they're done.** Write at least one criterion, and what is out of scope:

```text
- Given "Hello World" when slugify is called then it returns "hello-world"

Non-goals: transliteration. Constraint: no new dependencies.
```

Without criteria, the Supervisor asks you for them instead of starting, and that counts towards `maxWaiting`. The follow-up
issues that the factory files itself usually have none, so add them before you label one.

What happens when something interrupts it:

| Interruption | What it does |
| --- | --- |
| Usage limit, billing or expired sign-in | Waits for the reset, or tries again every 30 minutes, then carries on. This doesn't count as a failure. |
| No internet connection | Checks again every 5 minutes, then carries on. |
| Server restart | Carries on with the issue it was working on, at most twice per issue. |
| Sleeping Mac | The factory keeps the Mac from going to sleep by itself during a run. It can't stop a closed lid or **Sleep** in the Apple menu. A step that such a sleep cut off starts again two minutes after the Mac wakes, at most three times. |

## The background service (macOS)

launchd starts the server when you log in, and again if it stops. It has run on one Mac so far.

Run the commands below from the checkout, in a normal Terminal window: a script or an agent's shell can have another `PATH`, and the
service would copy that. The first only checks that no other lightsOff server is running, because two can't share a factory
home.

```bash
if curl -s -o /dev/null http://127.0.0.1:7431; then echo "Stop the running server first"; else echo "Ready"; fi
```

```bash
mkdir -p ~/Library/LaunchAgents
```

```bash
sed -e "s|@NODE@|$(command -v node)|" -e "s|@PATH@|$PATH|" -e "s|@REPO@|$PWD|" -e "s|@HOME@|$HOME|g" docs/lightsoff.plist > ~/Library/LaunchAgents/com.lightsoff.factory.plist
```

The installed file gets the `PATH` of the terminal you run this in, so that the service finds the same tools. **Check that it
does** before you start it: a tool can be installed twice, and the wrong copy can be old or broken. This runs each tool with
the service's `PATH`. Add the tools that your repositories' install and test commands use, and compare the output with
`<tool> --version` in your terminal. If a tool prints an error or no version, don't start the service.

```bash
for t in node git gh claude pnpm cargo; do echo "== $t"; env -i HOME="$HOME" PATH="$(plutil -extract EnvironmentVariables.PATH raw ~/Library/LaunchAgents/com.lightsoff.factory.plist)" sh -c "command -v $t && $t --version"; done
```

Check the sign-ins the same way. `claude` needs `USER` to find its sign-in; launchd sets that for the service by itself.

```bash
for t in gh claude; do echo "== $t"; env -i HOME="$HOME" USER="$USER" PATH="$(plutil -extract EnvironmentVariables.PATH raw ~/Library/LaunchAgents/com.lightsoff.factory.plist)" sh -c "$t auth status"; done
```

Then start it:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.lightsoff.factory.plist
```

The service uses the sign-ins of `gh` and `claude` that you already have. Open http://127.0.0.1:7431 and let one small issue
run before you leave it alone. After you install or move a tool, run the `sed` step again and restart the service.

### Update or restart it

Only do this when nothing is running, queued or waiting for you to approve its plan, design or pull request: a stop
interrupts runs. The **Work** page lists every work item with its status. Always stop the service first, because agents'
shell commands are refused when the checkout changes under a running server.

```bash
launchctl bootout gui/$(id -u)/com.lightsoff.factory
```

To update, and not only restart:

```bash
git fetch origin && git merge --ff-only origin/master && pnpm install --frozen-lockfile && pnpm build:web
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.lightsoff.factory.plist
```

### Remove it

Run the `bootout` command above, then delete `~/Library/LaunchAgents/com.lightsoff.factory.plist`. The ledger
and your settings stay.

### Good to know

- The log is `~/Library/Logs/lightsoff.log`. Nothing rotates or shortens it.
- Logging out stops the service and interrupts its runs. They count as cut off by a restart.
- While it is installed, don't start the server another way. A second one exits with "lightsOff is already running".

### The log keeps saying "lightsOff is already running"

Either another server is running, or a power cut left the lock file behind and its process number now belongs to another
program. See which program that is:

```bash
ps -p "$(cat .factory/factory.lock)" -o pid,command
```

- **The command ends in `src/server/main.ts`:** a server is running. Stop that one.
- **Any other program:** the lock is stale. Delete `.factory/factory.lock`, and the service starts within 30 seconds. Don't
  stop the other program.
- **Nothing is listed:** there is nothing to delete. The server replaces such a lock itself.
