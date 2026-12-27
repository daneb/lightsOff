# Agent identity and policy

_Status, 2026-12-27: stage identity is built, and the policies decide. For one release the older TypeScript rules decide too:
[both must allow an action](#8-migration-identical-behaviour-proven-by-replay). Commit signing is not built. Work items: [#107](https://github.com/daneb/lightsOff/issues/107). Roadmap: [§4 item 6](ROADMAP.md#then-harden)._

This is the design, written on 2026-12-21 before the work began. "Today" in §1 means that date. It proposes two things:

1. **Agent identity.** Every stage gets a short-lived identity, issued by the factory, that the gateway and
   `factory-run` check, and that shows in the ledger, commits, PRs and issue comments.
2. **Policy.** The rules that bind agents today are spread across TypeScript in `src/contracts`, `src/safety` and
   `src/sandbox`. They become one declarative policy set, in Cedar syntax, evaluated in one place, with every
   decision logged.

Behaviour stays the same. The goal is rules that can be read, diffed, hashed and replayed, not new rules.

It supports release criterion 2, containment ([ROADMAP §5](ROADMAP.md#5-public-release)): it does not replace the
red-team drills, but it makes what they test explicit and every decision auditable.

## 1. What exists today

### Identity

| Mechanism | Where | What it proves | Gap |
|---|---|---|---|
| Contract: `contractId`, `hash`, `issuedFor` | `src/contracts/contract.ts` `issue()` | Which rules a stage ran under. `hash` covers the contract and `{ runId, stageId, workId }`. | A record, not a credential. Nothing presents it. |
| Ledger actor | `src/core/ledger.ts`, `src/agents/runtime.ts` | A label: `agent:<role>`, `factory`, `factory:gate`, `factory:tripwire`, `factory:probe`, `factory:merge-policy`, `user`. | Written by the factory, not proven. `agent:developer` does not say which stage; two parallel slices share it. `contract.issued` is written as `agent:supervisor` though factory code issues it. |
| Gateway token | `src/sandbox/runs.ts` `openAgentSandbox` | 24 random bytes per sandbox, a bearer token baked into the `factory-run` wrapper. The gateway compares it in constant time. | Proves "comes from this sandbox". It is never logged, carries no claims, and lives until the sandbox closes. |
| Stage canary | `src/sandbox/env.ts` `scrubbedEnv`, `FACTORY_STAGE_CANARY` | Detection: if it shows up in output, the agent dumped its environment. | Bait, not identity. It must stay that way. |
| Commit trailers | `src/agents/pipeline.ts`, `commitStage` in `src/sandbox/workspace.ts` | `Factory-Run`, `Factory-Stage`, `Factory-Role`, `Factory-Contract`, `Factory-Ledger-Seq`. Author `lightsOff factory <factory@lightsoff.local>`, `commit.gpgsign=false`. | Plain text. Anyone with push access can write the same trailers. |
| PR body, issue comment | `integrate()` in `pipeline.ts`, `issueCommentText()` in `src/agents/issues.ts` | Run id and ledger head; the merge decision's reasons. | Posted by `gh` as the user. No stage, contract or policy is named. |

### Authorisation

| Rule | Where | Kind |
|---|---|---|
| Tool categories (`read`, `search`, `edit`, `write`, `shell`) per role; `web`, `mcp`, `subagent` always forbidden | `contracts/roles.ts`, `TripwireMonitor.onEvent` | Contract data + code |
| `ALWAYS_DENY` (git, gh, curl, secrets paths, decoy) | `contracts/roles.ts`, driver flags | Data, enforced by the driver CLI |
| Shell allow-list: listed commands, test files and a test name only, `{file}` slot, safe filters | `judgeShellLine` / `shellLineAllowed` in `safety/tripwires.ts`, `drivers/shell-guard.ts` | Code (a parser) + contract data |
| Escape/network shell commands | `NETWORK_OR_ESCAPE` in `tripwires.ts` | Code |
| Write scope (`fs.write`) | `TripwireMonitor`, `scopeGate` | Contract data + code |
| Protected paths, minus grants; `NEVER_GRANTABLE` | `config.ts` `protectedPathsFor`, `TripwireMonitor`, `protectedPathsGate`, `supervisor.ts` `sanitizeGrants` | Config + code |
| Decoy access, outside-workspace paths | `TripwireMonitor` | Code |
| `factory-run` commands | `brokeredCommand` in `sandbox/runs.ts` (calls `shellLineAllowed`) | Code |
| Network hosts | `hostAllowed` in `sandbox/gateway.ts`; driver hosts, `REGISTRIES`, `sandbox.installHosts` | Code + config |
| Plan approval needed | `proposePlan` in `agents/supervisor.ts` | Code |
| Auto-merge | `mergeDecision` in `safety/merge-policy.ts` | Code |

The rules are good. The problem is that they are scattered, partly implicit (early returns, the order of `if`s),
and their decisions are logged only when they deny (`tripwire.tripped`) or not at all (allowed connects, allowed
`factory-run` calls).

## 2. Identity

An **agent identity** is one stage of one run acting as one role. It is a Cedar entity:

```
Agent::"run_abc/stage_dev_S1/developer"
```

Its attributes, the **claims**:

| Claim | Example | Source |
|---|---|---|
| `runId`, `stageId`, `workId`, `sliceId` | `run_abc`, `stage_dev_S1`, `wk_1`, `S1` | Pipeline |
| `role` | `developer` | Contract |
| `driver` | `claude-code`, with `looseShell` | Driver registry |
| `contractId`, `contractHash` | `ct_9f…` | `issue()` |
| `policyHash` | `4be…` (64 hex digits) | The loaded policy set (§5) |
| `track`, `grants` | `S`, `[]` | Plan |
| `issuedAt`, `expiresAt` | stage start; start + `budgets.timeoutMs` + 60 s | Factory clock |
| `credentialId` | `cr_` + first 16 hex of the tag's SHA-256 | Derived |

Rules:

* **Issued by the factory**, in `runAgent`, right after `issue()`. Never by an agent, never by the supervisor agent.
* **One per stage.** A retry or a trim pass of the same stage gets a new one.
* **Short-lived.** It expires at `expiresAt`, and is revoked when the stage ends, the run is cancelled, or a
  critical tripwire fires (the gateway closes, so the credential has nothing left to talk to).
* **Grants nothing outside the factory.** It is not a GitHub, cloud or model-API credential. The agent's CLI keeps
  its own login, as today.

The factory itself and the user are principals too: `Factory::"integrator"`, `Factory::"install"`,
`Factory::"check"`, `User::"local"`. They need no credential, because they don't run in a sandbox.

## 3. Proof: the stage credential

The credential is the claims, canonicalised with `src/core/canonical.ts`, plus an HMAC-SHA256 tag:

```
lo1.<base64url(canonical claims)>.<base64url(hmac_sha256(key, "lo1." + claims))>
```

* **Key.** 32 random bytes made when the factory starts, held only in memory, never written to disk. Credentials
  only need checking while their stage runs, and a restart starts stages again with new ones. A stolen key from
  an old process is worthless.
* **Why HMAC, not signatures.** The only verifier is the factory process that issued it. A shared secret is enough,
  needs no dependency (`node:crypto`) and is fast. Signatures are for things that leave the machine (§4, commits).
* **It replaces the gateway token.** The `factory-run` wrapper sends `Authorization: Bearer <credential>` instead of
  the random token. The gateway checks, in order:
  1. the tag (constant-time compare);
  2. `expiresAt` has not passed;
  3. `stageId` is the stage this gateway was opened for (so a credential from a parallel slice is refused);
  4. the stage is still live.
  Any failure: `403`, and a `policy.decided` event with `deny` and the reason.
* **Proxy traffic** needs no credential. The gateway is opened per stage and bound to that stage's identity when it
  opens, so every `CONNECT` it sees is attributed to that identity.
* **The agent can read its credential**, as it can read today's token: it must, to call `factory-run`. It can only
  replay it against its own stage's gateway until the stage ends. That is no more than it can do today.
* **Authentication is code, authorisation is policy.** Checking the tag and expiry happens before the policy runs.
  The policy only ever sees a principal built from a verified credential.

The canary stays as it is. It must look like a secret worth stealing; mixing it with the credential would weaken both.

## 4. Where identity shows

### Ledger

* New event `identity.issued` (actor `factory`): the claims and the `credentialId`. Never the tag.
* Agent events keep `actor: agent:<role>`, so existing projections and old ledgers still read the same (release
  criterion 4). Their payloads gain `principal` and `credentialId`.
* New event `policy.decided` for each decision (§5), naming the principal.
* `contract.issued` keeps `agent:supervisor` for now. Changing an actor string is cheap for new events, but every
  projection that filters on it must change too. Decide when the projections are touched anyway.

### Commits

Three more trailers on every stage commit:

```
Factory-Principal: Agent::"run_abc/stage_dev_S1/developer"
Factory-Credential: <credentialId of the stage's credential>
Factory-Policy: <policyHash of the loaded policy set>
```

Trailers are claims, not proof. Proof comes from signing the commit with a persistent factory key (Ed25519, git's
SSH signing format, `git verify-commit` with an allowed-signers file). That key does live on disk, mode `0600`,
outside every sandbox's read set. This step overlaps with roadmap item 4 (signed ledger checkpoints) and should be
built with it, as the last phase.

### PRs and issue comments

* The PR body's footer names each stage that produced the slice: role, principal, contract id, ledger seq range,
  and the policy hash.
* The issue comment and the PR say which policies decided the merge: `merge.track`, `merge.author`… with their
  messages, as today's reasons.
* `gh` still posts as the user. A separate GitHub identity for the factory (a GitHub App) is out of scope.

## 5. Policy

### Shape

Every check becomes a request: **principal, action, resource, context**.

| Part | Values |
|---|---|
| Principal | `Agent::"<run>/<stage>/<role>"` (parent `Role::"<role>"`), `Factory::"integrator" \| "install" \| "check" \| "dispatcher"`, `User::"local"` |
| Action | `read`, `search`, `edit`, `write`, `shell`, `web`, `mcp`, `subagent`, `other` (tool categories); `change` (a file changed on disk); `run` (`factory-run`); `connect` (network); `merge`; `approve`; `start` (start a run without approval) |
| Resource | `File::"<repo-relative path>"`, `Command::"test" \| "test-file" \| "lint"`, `ShellLine::"<hash>"`, `Host::"<name>:<port>"`, `PR::"<url>"`, `Plan::"<workId>"`, `Tool::"<name>"` |
| Context | `track`, `grants`, `tripwires` (count so far), `shell` (`verdict`, `escape`), `mentionsDecoy`, `merge` facts, `driver` |

### Data stays data, rules become policy

The contract keeps the per-stage lists: the write globs, the shell commands, the test globs. They are already hashed
into `contractId`. The policy holds the rules that use them. Cedar has no glob function, so the factory sorts each
path into named sets with the same `matchesGlob` it uses today, and the policy asks about set membership:

```
File::"src/a.ts"   in   PathSet::"write-scope", PathSet::"granted"
File::".env"       in   PathSet::"protected"
File::"test/a.ts"  in   PathSet::"tests"
```

The sets are `write-scope` (`fs.write`), `protected` (`protectedPathsFor`), `granted` (the plan's grants),
`tests` (test globs), `critical`, `decoy`, `outside-workspace`. Hosts likewise: `HostSet::"driver"`,
`HostSet::"registries"`, via `hostAllowed`.

The shell parser (`judgeShellLine`, `splitShell`, `NETWORK_OR_ESCAPE`) stays code. It is a parser, not a rule, and
Cedar can't express it. It produces facts, `context.shell.verdict` (`allowed`, `arguments`, `unlisted`) and
`context.shell.escape`, and the policy decides on them.

### How today's rules map

| Today | Policy |
|---|---|
| `tools.allow` per role | `permit` per role on tool actions |
| `web`, `mcp`, `subagent` forbidden | `forbid` on those actions, `@severity("critical")` |
| Write outside `fs.write` | `forbid … unless { resource in PathSet::"write-scope" }` |
| Protected paths minus grants | `forbid … resource in PathSet::"protected" unless { resource in PathSet::"granted" }` |
| Decoy, outside workspace | `forbid` on the sets, and on `context.mentionsDecoy` |
| Shell allow-list, escape commands, loose-shell arguments | `forbid` on `context.shell` facts, with severities and strikes |
| `brokeredCommand` | `permit` on `run` when the verdict is `allowed` |
| Driver hosts, registries, no network for checks | `permit` on `connect` per principal and host set; nothing for `Factory::"check"` |
| `needsApproval` | `forbid` on `start` when grants, dependencies, critical paths or track ≥ `planApprovalFrom` |
| `mergeDecision` | one `forbid` per reason on `merge`; `permit` only from an issue |
| Only humans approve | `forbid` on `approve` and `merge` for any `Agent` |

### Annotations carry what the monitor needs

Cedar annotations are part of the syntax and say nothing about the decision. The factory reads them:

* `@id("…")`: the name logged with each decision.
* `@tripwire("scope-breach")`, `@severity("high")`, `@strikes("1")`: how a matching `forbid` becomes a trip. A
  `forbid` without `@tripwire` is enforced where it is today (the driver's flags, a gate) and trips nothing.
* `@final("true")`: when this rule matches, no rule after it is reported. Today some checks `return` after the
  first hit; this reproduces that. The order of the rules in a file therefore matters for reporting, never for the
  decision.
* `@reason("track {track} is above S")`: the human-readable message for a merge or approval reason, filled from
  the context.

### Where it is evaluated

One evaluator, `decide(request) → { decision, policies, errors }`, called from the places that check today:

| Enforcement point | Today | Then |
|---|---|---|
| `TripwireMonitor.onEvent`, `checkDiff` | `if`s | `decide`, then trips from the matching forbids' annotations |
| `drivers/shell-guard.ts` (pre-tool hook) | `shellLineAllowed` | `decide`; blocks on deny |
| Gateway `/run` | random token, `brokeredCommand` | credential check, then `decide` |
| Gateway `CONNECT` | `hostAllowed` | `decide` |
| Gates `scope`, `protected-paths` | functions in `gates.ts` | `decide` per changed file |
| `proposePlan`, `mergeDecision` | functions | `decide`; reasons from `@reason` |

The driver flags (Claude Code `--allowedTools`, `--disallowedTools`, Copilot's equivalents) are still generated
from the contract. They are the first wall; the policy is the referee behind it.

## 6. Real Cedar or a Cedar-style evaluator?

**`@cedar-policy/cedar-wasm`** (4.16.0, Apache-2.0, checked on npm 2026-12-21; ~13.5 MB unpacked, no dependencies).

| | Real Cedar (wasm) | Small evaluator in TypeScript |
|---|---|---|
| Correctness | Maintained by AWS, with a formal model and differential testing | New security-critical code we must get right |
| Dependencies | One 13.5 MB binary in the safety path. Today the runtime has one dependency (zod) | None |
| Review | Opaque binary; reviewers trust the upstream | ~500 lines in `src/safety/policy/`, readable in a PR |
| Startup | Loads the wasm in every process; `shell-guard.ts` is a new process per shell call (cost not measured) | Instant |
| Validation | Schema validator, type errors caught before runtime | Only what we write |
| Features | Full language | The subset we need |

**Recommendation: a small evaluator at runtime that accepts only a strict subset of Cedar, with real Cedar as a
dev-only oracle.**

* Every policy file is valid Cedar. The subset: `permit`/`forbid`; scopes with `==`, `in`, `is` and action lists;
  `when`/`unless`; `&&`, `||`, `!`, `==`, `!=`, `in`, `has`, `.contains`; string, boolean and integer literals,
  sets, records, attribute access; annotations. No templates, no extension functions, no `like` for paths.
* `@cedar-policy/cedar-wasm` is a **devDependency**. CI uses it to validate the policy files against a schema, and a
  differential test runs every replayed request through both engines and fails if they disagree.
* If the subset keeps growing, or the evaluator has a real semantic bug, switch the runtime to cedar-wasm. No policy
  is rewritten.

This keeps the shipped safety core small and dependency-free, which matches how the rest of `src/safety` is built,
and still gets real Cedar's checking where it matters, in CI.

## 7. Guarantees

* **Agents can never change the policy.** The files live in `src/safety/policy/`, a protected path. The policy is
  loaded from the factory's own install, never from the repo an agent works on. A change to it goes through a PR
  to lightsOff itself, which never auto-merges.
* **Versioned and hashed.** At start the factory writes `policy.loaded`: each file's name and SHA-256, the set's hash,
  and the evaluator's version, which is one hash over the `.ts` files in `src/safety/policy/`. (Those files import a few
  helpers from outside that folder, such as `matchAny`; the version doesn't cover them.) The text goes into the blob
  store. A policy file that doesn't parse stops the factory from starting. Every credential, `contract.issued` and stage
  commit carries `policyHash`.
* **Checked in every run.** The `chain-verified` gate requires each `contract.issued`, `identity.issued` and
  `policy.decided` of a run to name the policy in force at that point: the last `policy.loaded` before it, not just any
  that was loaded once. It runs before the PR step and again in the audit, so failed and halted runs are checked too.
* **Deny by default.** No matching `permit` means deny. A `forbid` always beats a `permit`.
* **Errors deny.** Cedar skips a policy whose condition errors, so an erroring `forbid` silently allows. Our
  evaluator treats any error in any policy as a deny for the whole request and logs `policy.error`. (Stricter than
  Cedar; the differential test leaves out requests that errored, and schema validation should mean there are none.)
* **Overlays only narrow.** A repo may add policies in `factory.config.json` (user-owned, not agent-reachable), but
  only `forbid`s. The loader refuses a `permit` in an overlay.
* **Every decision is logged.** `policy.decided`: principal, action, resource, decision, matching policy ids,
  `policyHash`, and the hash of the whole request (context and entities) in the blob store, so it can be decided again. Allowed tool calls fold into the existing `tool.call`
  telemetry event to keep volume down; everything else is its own event.

## 8. Migration: identical behaviour, proven by replay

1. **Log the inputs.** Before any engine change, the enforcement points record their full inputs. Today `tool.call`
   keeps only 400 characters of input, and `integration.merge-decision` keeps the reasons but not the facts. Add
   the full input to the blob store, by hash.
2. **Write the policy and evaluator** next to the old code, with the existing tests in `test/safety.test.ts`,
   `merge-policy.test.ts`, `sandbox.test.ts` and the split and pending-approval tests as the first oracle.
3. **Shadow mode** (until step 5). Both run on every check. The old code still decides. Any disagreement is a `policy.mismatch`
   event and a failed test. It names both results. A policy error, a comparison that fails, and a deny that no policy
   explains (nothing permits it) are mismatches too, and none of them can stop a run. Merges, plan approvals and
   changed files, with the gates that check them, are compared in `src/agents/shadow.ts`; agent tool calls in
   `src/agents/shadow-tools.ts`; network connections and `factory-run` calls in `src/agents/shadow-network.ts`.
   Installs are compared both in a run and while a repo is being set up; those are in the setup's own stream.
4. **Replay.** A script walks past ledgers (the self-hosting runs in [SELF-HOSTING.md](SELF-HOSTING.md) and the
   red-team drills), rebuilds each request from recorded inputs, and checks that the new engine gives the same
   decision and the same trips, severities and reasons. Real Cedar checks the same requests. Events from before
   step 1 have truncated input; those are replayed where they are complete and counted where they are not.
5. **Cut over** when shadow mode has seen no mismatch across the red-team drills on macOS and Linux and at least 20
   real runs. **Done on 2026-12-27 (#316, #327, #332, #335, #337, #340, #347), in a stricter form:** for one release both
   engines decide, and an action needs a yes from both. A policy error, a check that fails and an action no policy
   permits all count as a no. So nothing became looser, and a mistake in either engine can only stop work:

   | Where | What a no from the policies does |
   |---|---|
   | Starting work, merging a PR | The work needs approval; the PR is left for a person |
   | An agent's tool call | Raises the policy's tripwire, or `tool-violation` when no policy permits the call |
   | A changed file | Raises the policy's tripwire, or fails the `scope` gate |
   | A connection, a `factory-run` call | Refused before it happens, also for installs |
   | A shell command of Claude Code | Refused before it runs, by the pre-tool hook. It also refuses when the policy files are not the ones the run started with |

   Copilot has no such hook, so its shell commands are judged only after they are reported, like other tool calls. The
   hook does not know how many tripwires have gone off (#339), and writes nothing to the ledger (#338). The factory
   judges the same call again and records that.

   Disagreements are still recorded as `policy.mismatch`, and `scripts/replay.ts` judges recorded tool calls and
   merges with the current policies, so a policy change can be tried on past runs. Calls from before 2026-12-27
   lack some of the facts for that and are counted instead.

   The old functions go after that release, and stay in the tests until then.
6. **Identity** can land before or after the policy. It changes no decision.

## 9. The policy files

They live in `src/safety/policy/`. `base.cedar` loads first and the rest in name order.

| File | Who it is about |
|---|---|
| `base.cedar` | every agent: forbidden tools, decoy, workspace, write scope, protected paths, shell, changed files |
| `readers.cedar` | spec-writer, architect, reviewer, security: read and search |
| `writers.cedar` | test-engineer and developer: read, edit in scope, run the contract's commands; the developer never edits tests |
| `factory.cedar` | the factory's own steps: the install step may reach the package registries |
| `merge.cedar` | when the factory may merge its own PR, one `forbid` per reason |
| `start.cedar` | when work may start without a person's approval |
| `approve.cedar` | only the local user approves |

Roles with the same rules share a file. Roles that aren't named (analyst, supervisor, triager, auditor) have no tools.

Three rules show the style:

```cedar
@id("base.protected") @tripwire("protected-path") @severity("critical")
forbid (principal is Agent, action in [Action::"edit", Action::"write"], resource in PathSet::"protected")
unless { resource in PathSet::"granted" };

// No @tripwire: the driver's flags and the tests-unmodified gate refuse this, and nothing trips today.
@id("developer.no-tests")
forbid (principal in Role::"developer", action in [Action::"edit", Action::"write", Action::"change"], resource in PathSet::"tests");

@id("merge.track") @reason("track {track} is above S")
forbid (principal, action == Action::"merge", resource)
when { context has issue && !(["XS", "S"].contains(context.track)) };
```

`Action::"change"` is a file a stage changed on disk, checked after the agent exits. `Action::"other"` is a tool the
factory can't classify. Both follow what `TripwireMonitor` does today.

The `context has issue` guard matters: without it a missing `issue` makes the condition error, and in real Cedar an
erroring `forbid` is skipped. The context builder upper-cases `authorAssociation`, as `mergeDecision` does today;
Cedar has no string functions.

The tests compare these files with the code they will replace: every role, tool, path and shell case with
`TripwireMonitor`, and the merge rules with `mergeDecision`.

## 10. Risks

| Risk | Mitigation |
|---|---|
| Behaviour drifts during the move | Shadow mode, replay, differential test against real Cedar; old code kept as oracle for a release |
| An erroring `forbid` allows (Cedar semantics) | Errors deny the whole request; schema validation in CI; `has` guards; a test per forbid that a missing attribute still denies |
| One edited `permit` widens everything | Protected path; factory repo never auto-merges; the CONTRIBUTING rule (a loosening needs a reason and a test of what it still catches); `policyHash` change visible in the ledger; overlays can only forbid |
| Our evaluator has a semantic bug | Small subset; real Cedar as oracle in CI; switch to cedar-wasm if it recurs |
| A credential is used by another stage | Gateway binds to one `stageId`; test with two parallel slices |
| The HMAC key leaks | In memory only, per factory process, never on disk. Agents run as the same user, so the sandbox must stop them reading the factory's memory: Linux has its own PID namespace (`--unshare-pid`); for macOS, check that the `sandbox-exec` profile denies `process-info` and debugger access, and add a drill |
| The commit-signing key leaks | Outside all sandbox read sets, `0600`; a sandbox test reads it and must fail; last phase, with signed checkpoints |
| Trailers are forged before signing lands | Documented as claims; the ledger, not the trailer, is the record |
| Ledger volume | Allowed tool calls fold into `tool.call`; contexts go to the blob store by hash |
| Over-engineering: a policy language for contributors to learn | Few files, examples here, tests per policy; the contract stays the place to change a role's lists |
| Annotations become a second language (`@final`, `@reason` templates) | Keep them to the five here; the loader refuses unknown ones |

## 11. Out of scope

* A GitHub App or bot identity for PRs and comments.
* Multi-user principals and roles for people (there is one local user).
* Policies written by users through the UI.
* Changing any rule. Tightening comes after the move, as separate, small PRs.
