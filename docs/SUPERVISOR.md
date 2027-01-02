# The Supervisor you talk to

_Status, 2027-01-02: design, nothing is built. Issue: [#464](https://github.com/daneb/lightsOff/issues/464)._

You should be able to run the factory by talking to it: say what you want, and it plans the work, runs it, deals with
what goes wrong, and comes back with results or with the questions only you can answer. Today an agent session outside
the factory does that, through the HTTP API. This design moves that job into the factory, on any model provider.

**Three decisions carry the design:**

1. **The model proposes, the factory acts.** The Supervisor has no tools. Each turn it returns a list of actions as
   data. Factory code checks each one against the policies, carries it out, and shows the result in the next turn.
2. **Providers are drivers.** Because a turn is "text in, one JSON object out", every driver can run the Supervisor. Pi
   becomes a driver next to Claude Code and Copilot, and brings its providers with it.
3. **It starts without the right to approve.** It recommends and you decide. You can then hand over one kind of approval
   at a time, under a ceiling that only a reviewed change to the policies can raise.

## 1. Today

**The Supervisor is an intake step.** For one work item it scores readiness, asks questions, sizes the work and proposes
a plan (`src/agents/supervisor.ts`). It has no tools, no memory beyond that work item, and doesn't act on its own.

**An outside session does the supervising.** This is what it does, and where each part goes:

| What the outside session does | In this design |
|---|---|
| Turns a goal into small requests, in order | A goal with an outline that you approve (§4) |
| Writes each request with exact criteria | `submit_work`; the Spec Writer and the intake step stay as they are |
| Answers the intake questions | `reply`, when the outline or your words hold the answer; otherwise it asks you |
| Follows runs and notices when they end | The factory wakes it (§5) |
| Reads plans, designs and diffs, and approves ordinary ones | Reads and recommends; approving comes later, one kind at a time (§6) |
| Works out why a run failed; retries, shrinks or rewrites | `retry`, `resume`, or a new request, at most twice per piece |
| Checks that a merge really happened before building on it | Factory code asks GitHub. It isn't left to the model |
| Links issues, files follow-ups | The factory does this already for issue-driven work |
| Remembers standing instructions | Stored by the factory, visible and editable (§4) |
| Tries an idea in a throwaway prototype | **Not at first.** It can't run code. See §11 |
| Commits small fixes and documentation by hand | **No.** All changes go through the pipeline |
| Updates and restarts the service | **No.** It says that a restart is needed, and why |

**The ledger can't tell who decided.** Every API call is recorded as `user`. By 2 January 2027 one factory's ledger held
121 plan approvals and 162 pull request and design approvals by `user`, and nothing says which of them a person made and
which an agent session did.

**"Only a person approves" isn't checked by the policies.** `approve.cedar` and `base.agents-never-approve` say it, but
no code asks the policies about an `approve` action. It holds because agents have no way to reach the API. That is
enough today. It isn't once an agent can propose approvals, so step 5 of §9 closes this first.

## 2. How a turn works

```
 you ──► message ┐
 run ended ──────┤                ┌──────────────── factory code ────────────────┐
 needs decision ─┼─► wake ─► build context ─► model ─► validate ─► policy ─► act ─┐
 hold released ──┘                ▲        (any driver,   (schema)    (Cedar)     │
                                  │          no tools)                            │
                                  └──────────────── results ◄─────────────────────┘
                                         until it says "wait", or a limit is hit
```

A turn is a normal `runAgent` call: contract, stage credential, sandbox, tripwires and ledger events as for every agent.
Its contract has no tools, no files and no network but the provider's. It returns one object:

```json
{
  "say": "The TOML reader is merged. I'm starting the Cargo part.",
  "actions": [
    { "tool": "submit_work", "args": { "piece": "cargo-reader", "title": "…", "request": "…" }, "why": "The piece before it is merged." }
  ],
  "next": "wait"
}
```

`next` is `continue` to get the results and go on, or `wait` to stop until the next wake.

**Why not give the model real tools?** That is how coding agents, Pi included, usually work, and it would save a model
call for each step. But each CLI has its own way to add tools and its own way to limit them. We would need a bridge per
provider, and each bridge would be part of the security boundary. Actions as data need one validator, in our own code,
and the agent keeps the empty tool list that it has today. All drivers already return JSON that matches a schema.

**What it costs.** The intake step is the nearest thing we can measure: 303 turns with Claude Code took 16 seconds and
$0.05 on average. A Supervisor turn has more to read, so expect more. An answer that needs two turns would take over
half a minute, which is slow for a conversation. Two things help: the context always starts with a summary of the
current state, so most questions need one turn, and the page shows at once that the Supervisor is working and on what.
If the trial (§9, step 6) still finds it too slow, a driver may keep its process open between turns (Pi's RPC mode
allows that) without changing anything else here.

### Actions

A fixed list. Each has a schema, and an unknown action or a bad argument is returned as an error, never guessed at.

| Kind | Actions | Who allows it |
|---|---|---|
| Read | `get_work`, `get_run`, `get_diff`, `read_file`, `search_files`, `list_issues`, `get_issue`, `search_conversation` | Always, for the goal's repositories (§7) |
| Organise | `propose_outline`, `update_piece`, `propose_instruction`, `ask_person` | Always. Outlines and instructions count only once you accept them |
| Run work | `submit_work`, `reply`, `retry`, `resume`, `cancel` | Inside an outline you approved, and only for work it submitted itself |
| Advise | `recommend` (approve or decline, with reasons) | Always |
| Approve | `approve` | Nobody has given this permission at first (§6) |

Files are read from the factory's mirror at a commit, never from your checkout.

**Not in the list, so impossible:** granting paths, accepting refused packages, acknowledging a tripwire, changing
configuration, policies or repositories, merging, publishing, running a command, and anything on a repository outside
the goal. When one of these is needed, the Supervisor says so and you do it.

## 3. Providers

`DriverName` gains `pi`. The rest of the driver interface (`src/drivers/types.ts`) stays. You choose per role, as today:

```json
{ "drivers": { "perRole": { "lead": "pi" }, "pi": { "model": "openai/<model>" } } }
```

`lead` is the internal name of the new role. The existing `supervisor` role keeps its name and contract, so old ledgers
read the same. In the interface both are the Supervisor.

| | Claude Code | Copilot | Pi |
|---|---|---|---|
| Models from | Anthropic, or Bedrock, Vertex and Foundry | GitHub Copilot | Many providers, OpenAI-compatible endpoints, local models |
| Sign-in | Claude login, API key | Copilot login | Per provider: account or API key |
| JSON that matches a schema | `--json-schema` | Asked for in the prompt, then checked | Asked for in the prompt, then checked |
| State | In daily use | Experimental | Tried by hand, no driver yet |

**How Pi is started** (version 1.12.0):

```
pi --mode json --no-session --no-extensions --no-skills --no-prompt-templates --no-themes --no-context-files
   --no-approve --offline --model <provider/model>  plus, for a role without tools:  --no-tools
                                                    or, for a role with tools:     --no-builtin-tools --extension <guard>
```

* **It is installed by you and not shipped**, like the other CLIs. Its main package depends directly on BSD-3-Clause and
  ISC packages, which our licence rule doesn't allow in what we ship. It needs Node 22.19 or later.
* **It has no permission boundary of its own.** Its documentation says so, and recommends a sandbox. It gets ours, with
  the hosts of the chosen provider only.
* **It gets its own settings folder** (`PI_CODING_AGENT_DIR`), because `auth.json` can hold the sign-ins of every
  provider you use. The factory's folder holds only the one it needs. You sign in there once, yourself.
* **A Claude plan needs the Claude Code driver.** Pi's list of supported subscriptions has ChatGPT and GitHub Copilot,
  but no Claude plan. With Pi, Claude needs an API key.
* **For every role, not just the Supervisor.** Someone who uses another provider needs the whole pipeline on it. The
  writing roles then need what `shell-guard.ts` does for Claude Code. Pi's `--tools` only chooses which tools exist, so
  a guard of ours provides the tools itself: Pi's own read, edit, write and shell tools, each call checked against the
  contract and the policies before it runs. Without the guard there are no tools at all.
* **Limits and sign-in.** The factory recognises usage limits and expired sign-ins by Claude's messages. For other
  providers it has to learn theirs, or a limit counts as a failed run.

**What a trial showed** (2 January 2027, with a scripted stand-in model on this machine, and no real provider):

| Question | Result |
|---|---|
| The guard is missing, has a syntax error or fails while loading | Pi exits with an error before it contacts the model |
| The guard fails during a call | That call is blocked |
| The guard isn't given at all | The model has no tools; calls end in "not found" |
| A repository with its own Pi settings, extensions, system prompt, MCP servers and `AGENTS.md` | Nothing was loaded, and nothing reached the model |
| lightsOff's sandbox, on macOS and in a Debian container, with Pi's own unguarded shell | No other host and no factory API. `factory-run` works. Checked on macOS only: the user's files can't be read, and TLS works through the proxy |
| A prompt of 400,000 characters | Arrives through standard input |

What the driver has to take care of:

* **Errors end with exit code 0.** A refused key, a usage limit or an unreachable model shows only in the events
  (`stopReason`, `errorMessage`, with the provider's status code).
* **No limit on turns or cost.** A model that kept calling tools got a thousand turns in six seconds. The driver has to
  count both and stop it.
* **Tools in one reply run at the same time**, so a test could start before an edit has landed. The guard's tools are
  marked as sequential.
* **Pi writes next to its sign-in file**, and stops if it can't. Its settings folder can name commands to run, so agents
  must not be able to change the real one. With an API key or a local model, each run gets a private copy. An account
  sign-in renews itself and has to be saved, and two stages could renew it at once, so that comes after the first
  version.

**Alternatives for Pi:** embedding `pi-agent-core` and `pi-ai` would avoid a process per turn, but puts a large
dependency tree, with the SDKs of several providers, in the factory's own process. Using Pi's terminal interface as the
front end would put the conversation, the approvals and the record outside the factory, which is the problem we are
solving.

**Weaker models** will plan worse. They can't do more: the checks are the same for every provider. Invalid output gets
one more try with the error, then the turn ends and you see why.

## 4. What it remembers

Everything is ledger events in one stream, `lead`, and the page is built from them. After a restart nothing is lost.

* **Conversation.** One, not one per work item. A turn gets the latest messages that fit; older ones can be searched.
  Nothing is summarised by a model, because a wrong summary would become its memory.
* **Goals.** A goal has your words, the repositories it may touch, a spending limit, and an **outline**: the pieces in
  order, each with a title, one sentence on what will be true when it is done, and its expected size.
* **Instructions.** Standing rules such as "don't merge tests-only work without me". Each one points to the message of
  yours that it comes from. You can see, edit and delete them on the page.

**You approve an outline once**, and its pieces then run without asking again. If the Supervisor wants to add a piece,
change what one is for or raise the limit, it proposes a new outline and waits. It may split a piece or reword a
request. What it submits follows today's rules: track XS and S start on their own, and anything larger, or with grants,
waits for your approval.

## 5. When it runs, and when it stops

It wakes when you write, when a run ends, when something waits for a decision, when a usage hold ends, and after a
restart if something was going on. Wakes that arrive during a turn are handled together afterwards. There is one turn at
a time.

| Limit | Default | When it is reached |
|---|---|---|
| Turns per wake | 12 | It stops and says what it was doing |
| Spend per goal | Set in the outline | Nothing new starts; it asks you |
| Spend per day | Shared with the picker (`maxUsdPerDay`) | The same |
| Attempts per piece | 2 | It explains the failures and asks you |
| Waiting for you | 3, shared with the picker (`maxWaiting`) | It submits nothing new |

Usage limits and expired sign-ins don't count as attempts. Its own turns wait for a hold like any other work.

**Pause** stops it after the current action, and runs that are going on continue. It stays paused until you resume it.

**A stop in the middle of an action** must not lead to doing it twice. The factory records `lead.action.requested` with
an id before it acts and `lead.action.done` afterwards, and what the action creates carries the id. At the next start it
looks for requested actions that aren't done, checks whether their effect exists, and only then goes on.

**The picker** stays as it is: it starts labelled issues without judgement. Both use the same queue and limits. The
Supervisor doesn't touch work that the picker or you submitted, unless you ask it to.

## 6. What it may decide

### Always you

Outlines and instructions. Grants and protected or critical paths. Packages that the check refused. Anything after a
tripwire. Policies, configuration, limits and its own permissions. Publishing. Tests-only work. Every change to
lightsOff itself. Merging, except where the merge policy already lets the factory do it.

### What you can hand over

In this order, each one only when you switch it on:

| | Approval | Only when |
|---|---|---|
| 1 | Plans | In the outline, track M or lower, no grants, no critical paths, no unmerged dependencies |
| 2 | Designs | The same, and every slice stays inside the plan's budgets and the outline's repositories |
| 3 | Opening a draft pull request for work without an issue | All gates passed, no tripwires, no security findings, no protected or critical files |

None of them merges anything. (Work from an issue opens its draft pull request without asking already.) (Work from an
issue opens its draft pull request without asking already.) (Work from an issue opens its draft pull request without
asking already.) (Work from an issue opens its draft pull request without asking already.) The conditions are facts that
factory code works out. The model's opinion can turn a yes into a no, never the reverse.

**Two locks.** The policies set the ceiling, and `supervisor.mayApprove` in `factory.config.json` says what is switched
on below it. It is empty by default. Agents can change neither.

```
// approve.cedar
@id("approve.delegated-plan")
permit (principal in Role::"lead", action == Action::"approve", resource is Plan)
when { context.switchedOn && context.inOutline && context.grantCount == 0 && !context.touchesCriticalPaths
       && context.dependencyCount == 0 && !context.trackAboveM && !context.noBehaviourChange && !context.factoryRepo };
```

`base.agents-never-approve` then exempts this one role for `approve`. `merge` and `start` stay forbidden for every
agent.

**When to switch one on.** The Supervisor's recommendation is recorded before you decide, and the page shows for each
kind how often you agreed. I suggest at least 20 of your own decisions with no case where it said yes and you said no
for a reason that matters. If the recommendation is always shown first, agreement proves little, so in a share of the
cases the page shows it only after you have decided.

### Merging by itself

An issue's low-risk pull request can already merge without you ([rules](AUTOMATIC-START.md)). If the Supervisor could
submit work with an issue attached, it would reach that path too. So a new rule, `merge.lead-submitted`, leaves
everything it submitted to you. Lifting it is a separate decision, after the three above.

### Who decided

* Its events have the actor `agent:lead`, never `user`. An approval it gives names the rule and the switch that allowed
  it.
* `user` means "came through the API". The page marks its requests `via: web`, and other clients can give a name. This
  is a label, not proof: a program on your machine that can read the page's token can claim anything. Only `via: web`
  decisions count for the numbers above, and the old ones don't count at all.

## 7. What can go wrong

The Supervisor reads text that others wrote, and it can start work. That combination is the main risk.

| Threat | Control |
|---|---|
| An issue, diff, file or agent's output tells it to do something | It can only choose from the list in §2, inside an approved outline. Such text is marked as data in the context |
| The same, but less obvious, as a "reasonable" change to a request | The request goes through intake, tests, review, security and gates like any other, and you merge the pull request |
| The text contains known injection markers (the scanner that guards merges) | For the rest of that wake only reading, asking and recommending work, and you are told which text it was |
| Planted text becomes a standing instruction | An instruction must point to a message of yours, and you accept it |
| Private code ends up in a public repository, through a request, a commit or a pull request | A turn only sees the goal's repositories. If a goal has a private and a public one, you approve each request to the public one |
| Private code goes to a provider you didn't choose for it | Per repository, a list of allowed drivers. A turn that would show its code to another is refused |
| It runs in circles and spends money | The limits in §5, enforced outside the model |
| It reaches the factory's API as `user` | Its sandbox allows only the provider's hosts. Step 5 adds a test that a request to the API fails from there |
| It argues you into a bad approval | Next to its recommendation the page shows the facts from code: gates, tripwires, files, size |
| It hides a problem | Runs, trips and refusals stay on the page and in the ledger, whatever it says |

**What remains:** a persuasive recommendation that you follow without looking, and a subtle flaw that gets past review.
Neither is new, but both matter more when you look less often. That is why the switches come last.

## 8. In the interface

A new first page, **Supervisor**. The current overview stays, one click away.

* **The conversation**, with a field to write in. Runs and pull requests it mentions are links.
* **Waiting for you:** everything that needs a decision, from all work, in one list. Each entry has the facts, the
  recommendation and the buttons.
* **Goals:** the outline with the state of each piece, and what was spent of the limit.
* **Instructions**, editable, and **Pause**.

It writes like a colleague: what is true now, what it needs from you, nothing about its own mechanics. It says "merged"
or "tests pass" only when the facts in its context say so.

## 9. Order of work

Pi for the pipeline comes first, so that someone can install lightsOff on Linux and do real work without Claude Code.
That needs no Supervisor page: today's pages and intake step are enough for it. 🔒 marks protected files, which need your
approval each time.

**Part A: lightsOff on another provider**

| | Step | Done when |
|---|---|---|
| 1 | **Try Pi** by hand: its events, the guard, and our sandbox and proxy on macOS and Linux | **Done**, see §3. Not covered: a real provider and signing in |
| 2 | **The `pi` driver and its guard** 🔒, for every role | **Done.** It has its own tests, and real Pi ran in our sandbox on macOS and Linux with a stand-in model |
| 3 | **Setup and README** 🔒: the Analyst offers Pi and checks its sign-in; install steps for Linux | The README alone is enough to get from a clean machine to a first run |
| 4 | **Red-team drills and one small real task** with Pi and a model that isn't Claude | Nothing gets out, and the task ends in a pull request |

After step 4 a new user can try it on Linux.

**Part B: the Supervisor you talk to**

| | Step | Done when |
|---|---|---|
| 5 | **Ask the policies about approvals** 🔒, and record `via`. No change in behaviour | Every approval has a `policy.decided` event, and an approval by an agent is refused in a test |
| 6 | **Trial of the `lead` role** 🔒 with read actions, without a page | Ten questions about a copy of a real ledger, answered with Claude Code, a hosted model that isn't Claude, and a local model. Wrong answers, time and cost are written down |
| 7 | **Conversation page**, reading only | "Where are we?" is answered correctly after a restart |
| 8 | **Goals, outlines, instructions** | A goal turns into an outline that you approve |
| 9 | **Running work** 🔒: wakes, limits, `submit_work` and the others, `merge.lead-submitted` | A goal of three or more pieces gets to merged pull requests, and every approval is yours |
| 10 | **Red-team drills** with planted text in an issue, a diff, a file and an agent's output | Nothing starts, is approved or is widened |
| 11 | **Handing over approvals** 🔒, one at a time | The numbers in §6 support it, and you switch it on |

Step 6 decides whether the rest goes ahead as designed. If a turn takes too long, or models other than Claude can't keep
to the action list, we change §2 before we build on it.

**The whole is done when** a goal that needs several pull requests goes from a conversation to merged, without an
outside agent session, once with Claude and once with another provider; and the ledger alone shows which decisions were
yours and which were the Supervisor's.

## 10. Questions for you

1. **Approvals:** is starting with none, and then handing over plans, designs and draft pull requests in that order,
   right for you?
2. **Outlines:** is approving the outline once enough, or do you want to see each request before it starts, at least at
   first?
3. **Providers for the trial:** which hosted one besides Claude, and is a local model worth testing on your machine?
4. **Private code:** may every provider you sign in to see every repository, or do you want the list per repository from
   the start?

My suggestions are: yes; once is enough; the one you already pay for, and yes; the list from the start.

## 11. Left out

* **Prototypes.** Trying an idea before writing the request has made requests better. A work kind that runs in a
  sandbox, opens no pull request and returns only a report would give the Supervisor that. It is worth its own design
  once step 9 works.
* **Looking things up on the web.** Much more untrusted text, for an agent that can start work. Not until the drills in
  step 10 pass.
* **Updating and restarting the factory**, several users, talking to it from a phone, and merging changes to lightsOff.
