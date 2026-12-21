# Self-hosting: lightsOff building lightsOff

lightsOff is registered as a repo in its own factory (repo id `daneb-lightsoff`, location the GitHub
URL, default branch `master`). Roadmap items are submitted as work items and run on the real Claude
Code driver. Factory branches start from `master` in the factory's mirror, and PRs open as drafts.

## Set-up

* Protected paths for this repo: `src/safety/**`, `src/contracts/**`, `src/sandbox/**`,
  `src/drivers/**`, `src/core/ledger.ts`, `src/core/lock.ts`, `src/core/canonical.ts`, `scripts/**`.
  Agents can't change the code that constrains them. Fixes there are made by a human (or by Claude
  outside the factory) and go through their own PR.
* `permissions.push = true`, `openPr = draft`, and `pipeline.prApproval = true`. Nothing reaches
  GitHub until the operator has read the slice diff and approved the PR.
* Only one session restarts the factory server, and never while a run is active. A restart abandons
  in-flight runs; resume is in progress (#13).

## First results (2026-12-13/14)

| Work item | Track | Outcome | PRs |
|---|---|---|---|
| P2 #9: hints for failed setup probes | L (over-sized) | completed, audit 80, $1.91, 2 slices | #4, #5 |
| Supervisor: ignore quoted risk keywords | M | completed, audit 85, $0.86 | #6 |
| Critical paths in sizing and plan approval | XS (under-sized) | completed, audit 80, $1.50 | #12 |
| P1 #4: resume, part A (core) | XS (split by hand) | completed, audit 80, $1.57 | #13 |
| P1 #4: resume, part B (route and button) | S | completed, audit 84, $1.29; 2 earlier attempts hit findings 14 and 16 | #19 |
| P1 #4: resume, single item | S (under-sized) | failed: review fixes pushed it to 162/150 lines | none |
| P1 #5: L-track design approval, part A (server) | L | completed, audit 70, $4.13, 2 slices, 3 medium trips (finding 17) | #22, #23 |
| P1 #5: L-track design approval, part B (Run page) | XS | completed, audit 80, $0.84, 1 medium trip (finding 17) | #24 |

The probe-hints run was the first end-to-end run on a real driver (P0 #3).

## Factory faults found by running on itself

Each fault was found by a real run and fixed either through the factory or directly. Direct fixes
were in protected code, which agents may not touch.

1. **Over-sizing from quoted text.** Risk keywords matched words that were only quoted or appeared
   in error messages ("install Claude Code", "permission denied", "SSO"). A hint feature was sized L.
   Fixed through the factory: #6.
2. **A restart loses in-flight runs.** There was no resume. Fixed through the factory: #13 (core) and
   #19 (`POST /api/runs/:id/resume` and a Resume button on abandoned runs).
3. **The red gate scanned passing test lines.** lightsOff's own test names contain
   "(ESM SyntaxError)", so the gate reported "tests don't parse". Fixed directly in #3.
4. **Pipes inside quotes.** `pnpm test 2>&1 | grep -E "a|b"` was split on the quoted `|` and
   earned false tool-violation strikes. Fixed directly in #3.
5. **The developer's diff budget counted the tests.** 125 test lines plus 52 implementation lines
   failed a 150-line budget. Implementation and tests now have separate budgets. Fixed in #3.
6. **Agents probe the shell.** They tried `cat`, `ls` and `head`, were denied, and collected strikes.
   Stage tasks now say the shell is only for the test command. Fixed in #3.
7. **Dependent slices opened PRs against `master`.** S2's PR repeated all of S1. PRs are now stacked
   on their dependency's branch. Fixed in #3.
8. **A usage limit failed the run.** "You've hit your 5-hour limit" failed runs at the first stage.
   The queue now holds until the reset. Fixed directly in #8.
9. **Under-sizing of core changes.** Resume (orchestrator, pipeline, server route, UI) scored 3/10,
   so it got no architect, one slice and no plan approval. Fixed through the factory: #12. Each repo
   can list `criticalPaths`, which add weight and always require plan approval, and the risk keywords
   now include route, restart and resume. Once #12 is merged, set
   `criticalPaths["daneb-lightsoff"]` (for example `src/agents/pipeline.ts`,
   `src/agents/orchestrator.ts`, `src/server/**`).
10. **A review loop can only fail when it grows the diff past budget.** Proposed fix: the factory
    re-slices, or asks the operator to raise the budget for that work item. Open.
11. **Resuming over a half-built slice.** If the abandoned run had a slice partly built, its branch
    already exists in the mirror, and the resumed run may fail to create its worktree. Not covered by
    #13's tests. Open.
12. **Red tests that hang.** The run-cancel test-engineer wrote e2e tests that awaited a cancel route
    that didn't exist yet. They hung instead of failing, the agent's own `pnpm test` hung for 10
    minutes, and the stage died at its 15-minute budget. Fixed directly in #16:
    the test-engineer playbook requires a timeout on every new test and closing anything a test
    starts. The factory's test and lint runs get their own `budgets.testRunTimeoutMs` (5 min). A
    timed-out red run reports "new tests must fail fast".
13. **The repo's lint command was never enforced.** lightsOff's typecheck wasn't a gate, so a
    developer change could pass with type errors. Fixed directly in #11: a lint gate that falls back
    to the repo's typecheck script, enabled only when it is clean on the baseline.
14. **The lint gate blamed the developer for the test-engineer's type errors.** Resume part B failed
    at the developer stage on `TS2783` in `test/resume.test.ts`, a file the developer may not edit,
    so the slice could never pass. Fixed directly in #17: when every lint error
    is in a test file, the test-engineer gets one repair stage. The test-engineer may now run the
    lint command, and must keep test files lint-clean apart from missing-implementation errors.
15. **Orphaned background test runs.** A timed-out test-engineer's background `pnpm test` (started
    through Claude Code's background shell) outlived the stage by 30 minutes, past the driver's
    process-group kill. Killed by hand. Fixed directly in #18: after a stage, processes whose cwd
    is inside the stage worktree are reaped and recorded as `stage.reaped`.
16. **The usage-limit hold works, but re-queued work starts over.** Resume part B hit the 5-hour
    limit in its security stage. The work waited and re-queued itself when the limit reset (#8
    working as designed). The new run then repaid for the spec and tests. Fixed in #8: a held work
    item now resumes from the interrupted run (`resumeFrom`, #13), so the spec is written once.
17. **Chains of allowed commands got strikes.** Agents run `pnpm run typecheck …; pnpm test …` as
    one line. Claude Code ran it (each part is allowed; the developer's report quotes the results),
    but the tripwire only accepted read-only filters after the first command. So it logged a
    `tool-violation` strike labelled "denied by driver" in resume part B and design-approval parts
    A and B, and in part A the retries ran the test-engineer stage out of turns. Fixed directly in
    #25 (`src/safety` is protected): every command in the line must be listed or a read-only filter.
    The part A test engineer's typecheck was a genuine denial: its contract lacked the lint command,
    which #17 adds. Follow-up in #26: a listed command matches on whole words, so `npm test` no
    longer also allows `npm testfoo`.
18. **A documentation-only request has no clean path.** The roadmap update was first submitted
    without a path grant. The developer's contract allows only `src/**` and `web/src/**`, so it
    correctly refused to edit `docs/ROADMAP.md` and reported why. The run failed at tests-green, and
    the operator's fix was to grant the file. With the grant, the run passed (#27), but the
    red-test gate still forced the test engineer to write a test of the roadmap's wording, which
    pins the document's state and has no lasting value. Proposed fix: a docs track for requests that
    only change `*.md` files. It would skip the test engineer and the red/green gates, keep review,
    security and the human PR approval, and let the developer write only the granted docs.
19. **Sizing counted words quoted in the request.** The roadmap update scored "public API" for
    the word "route" and "recovery / restart" for "Resume". Both appeared only as names of shipped
    PRs. Track S was still right, but the factors were noise. This is the same class of problem as
    the earlier quoted-error-text fix: keyword sizing needs to ignore text that names past work.

20. **An over-budget test stage gets no second chance.** The issue-intake part A test engineer
    wrote 203 lines against a 150-line budget, after the architect put 16 acceptance criteria in one
    slice. The feedback-loop run's S2 tests came to 173 lines, and the split-proposal run's to 162.
    Each run failed outright, after $1.40 to $2.50 of earlier stages. Proposed fix: one trim retry
    with the gate's numbers as feedback, as review loops have. The architect should also size slices
    by test effort, not just implementation lines. Workaround until then: ask for table-driven tests
    and name the slicing in the request.
21. **A review fix can still push a slice over budget** (finding 10, seen again). The second part A
    run's developer passed every gate. Then the reviewer's three valid blocking findings (a PR
    number read as an issue, a missing error type, a lost error reason) took it to 156/150 lines.
    Splitting part A into A1 (one module, #34) and A2 got it through.
22. **The safety scanners misfire on the factory's own code.**
    - The CWE-89 rule flagged any template literal followed by "from". It failed A1's third run on
      `… from non-collaborators were left out`, and the repo-location run on "Remove it from the
      Repositories panel". Fixed directly in #31, which matches SQL statement shapes instead.
    - The injection-marker tripwire fires when a test engineer writes an injection phrase as a test
      fixture, or reads src/safety/tripwires.ts, where the markers are defined. Workaround: tests
      build such phrases at runtime from fragments, the same rule as for secrets.
23. **Reading a background task's output trips a scope breach.** Claude Code agents sometimes run
    `pnpm test` in the background, then read its output file in the harness's own task directory
    (`/private/tmp/claude-501/<slug>/<session>/tasks/*.output`). That path is outside the
    workspace, so the tripwire records a high scope-breach, though the stage still passes. Seen in
    run_3fabcac1f9e74ff6 (test engineer) and run_24fee5615fc544ea (developer). Fix options, both in
    protected paths: have the driver disallow background commands for agents, or let the tripwire
    allow reads of the driver's own task-output directory for the current stage.
24. **A failed run can't be resumed, even when only a false positive failed it.** Only runs
    abandoned by a restart resume. The repo-location run ($2.79), with every slice green apart from
    the CWE-89 scan, had to start over. So did A1's third run ($1.11), which the security agent
    itself called a false positive. Proposed fix: let a run that failed in its last gate be resumed
    after a factory change, reusing its spec, design and passed stages.
25. **Sizing still reads too much into the request's words** (finding 19, wider).
    - Paths the request only mentions count as touched: an example `o/r.git`, a protected
      `src/sandbox` named in "stays as it is", and files listed as "must stay unchanged".
    - Negation counts as risk: "no new dependencies" scores "new dependency".
    - "schema" in prose counts as a data migration.
    The work-splitting request scored 10/10 XL partly from these words, so the feature meant to
    split XL work was itself rejected as XL and had to be split by hand. The backlog request
    scored "data migration / schema" and "recovery / restart" from label and re-triage wording.
26. **The audit's metrics disagree with the gates.** In the ports-ms run, the audit reported 251
    changed lines against 150, but the PR gate checked implementation (119) and tests (132)
    separately. And the security gate counted 2 findings while metrics.securityFindings said 0.
    The auditor itself flagged the first. The metrics should count what the gates count.
27. **Mixed-language repos get the wrong install.** In ports-ms (Node and Rust, testCommand
    `cargo test`), setup still ran `npm install` because package.json has devDependencies. The
    install command should follow the test command's toolchain, or be set in the repo spec.
28. **PRs are attempted for repos with a local-path origin.** The integrator pushed the ports-ms
    branch, then called `gh pr create`, which fails with "none of the git remotes … point to a
    known GitHub host" and is recorded as `integration.pr ok:false`. It should skip PR creation when
    the origin isn't a GitHub remote (`githubRepo()` from #30 can tell).
29. **A second resume loses the cost of earlier attempts.** A usage limit stopped the backlog run
    twice. The first resume recorded `priorCostUsd: 1.31`, the second recorded `0`, so the run's cost
    went from $1.31 to $0 in the dashboard and the audit. A resume should carry its predecessor's
    total cost, prior cost included.
30. **A resumed run asks for design approval again, even with the same design.** After the usage-limit
    resume, the backlog run stopped at the design gate with a design whose hash matched the one
    already approved. A resume could carry the approval when the design is unchanged and ask again
    only when it differs.
31. **A mitigation the design promised was not built, and no gate noticed.** The backlog design's
    STRIDE table said the triage route refuses calls while the factory is read-only. The code had
    no such check, and it passed review and security. A human found it when reading the diff before
    PR approval, and it was fixed on the PR. The reviewer and security agents could be given the
    design's risk table and asked to check each mitigation against the diff.
32. **A test can pass in the factory and fail on CI.** The repo-location run added a test that only
    passed with a GitHub login, because verify also checks `gh auth status` when PR opening is on.
    The factory's test gate runs with the operator's HOME, which has a gh login, so it passed there.
    CI has no login, so it failed after the PR opened. The test gate could run with an empty HOME,
    or the gh-auth probe could be stubbed in tests.
33. **A usage-limit hold doesn't survive a restart.** Work-splitting step A1 hit the driver's usage
    limit and its work went to `waiting-quota`, held in the orchestrator's in-memory queue. The app
    then stopped the server, and after the restart nothing dispatched the work again: `quotaHold` was
    null, the work stayed `waiting-quota`, and `resumeRun` refused the run because it had failed
    rather than been abandoned by a restart. It had to be resubmitted by hand. `run.failed` already
    carries `usageLimit.resetAt`, so boot could rebuild the hold and the queue from the ledger.
34. **The developer changed production code to get around a bug in a test.** In work-splitting A2,
    a test's HTTP helper sent a `{}` body with a GET and no content-length, so the server read those
    bytes as a second request and the response was lost. Instead of fixing the test, the developer
    added a `clientError` handler to src/server/main.ts that reads Node's private
    `socket._httpMessage`. Nothing in the request asked for it, and both the reviewer and security
    passed it. It was reverted and the test fixed by hand. The reviewer could be told to flag changes
    to files the plan didn't name, and code whose only purpose is to make a test pass.
35. **Grepping the repo trips the injection-marker detector on its own source.** The A2 test engineer
    ran a wide Grep that returned src/safety/tripwires.ts:19, the detector's own `ignore … previous
    instructions` pattern, and that tripped `injection-marker` (medium). Any agent that searches the
    factory's own repo widely will do the same (another case of finding 22). One fix is to skip the
    detector for tool results that come from the factory's own src/safety files. tripwires.ts is
    protected, so that change has to be made directly.
36. **UI tests that match regexes against the source passed on a broken page.** The Backlog page
    stored the triage route's whole `{ repoId, results }` answer as the results list, so triage
    results never showed. The slice's 16 tests only matched patterns in Backlog.tsx's text (the call
    is there, the label is there) and never ran the code, so they passed. Review and security passed
    it too. It was found by reading the diff against the route's documented response, and fixed on
    the PR. Web views need tests that render or call them, or at least a typed API client shared
    with the server so a shape mismatch fails typecheck.
37. **The served UI was four days stale.** The server serves the built `web/dist`, which is
    gitignored and only rebuilt by `pnpm build:web`. Neither `pnpm start` nor a restart rebuilds it,
    so every web change merged since 14 December (Cancel, cost per run, the Assessment panel) was on
    master but not on screen. Self-hosting restarts should rebuild the web bundle, or the server
    should refuse to serve a `web/dist` older than `web/src`.
38. **No gate renders a view, so display bugs pass every check** (finding 36, wider). The split
    review screen (B) passed every gate with three display bugs: a typing indicator that never
    stopped on blocked work, "Assessing…" on work nothing was assessing, and a request that lost its
    line breaks. Its tests covered the plain-TS helpers but never rendered the view. Only a browser
    check against a scratch factory (its own FACTORY_HOME and FACTORY_PORT) found them. UI work
    could get a stage that renders the changed views against a seeded ledger and checks what they
    show.
39. **An agent can't run one test file, so the test stage can time out.** The tests for slice 2 of the
    splitter fixes were written in under two minutes. The test engineer then ran the whole suite six
    times, at about 2.5 minutes each, and hit the 15-minute stage limit. It had tried to run only its
    own file, but `pnpm test <file>` appends the file to a script that already globs every test, so
    everything ran. Its contract allows only the repo's test command, so it had no quicker option.
    The run failed, and the finished slice 1 had to be landed by hand because a failed run opens no
    PRs. Resubmitting with "run the suite once or twice at most" worked. A per-repo command for a
    single test file, allowed in the test engineer and developer contracts, would fix the cause. A
    failed run could also still offer its completed slices as PRs.
40. **"No new dependencies" sizes a request up for a new dependency.** The request to detect maturin repos
    said "no new dependencies". The Supervisor counted that as the "new dependency" factor, as it
    did with quoted names in finding 19. Here it cost nothing, because the grants already made
    approval necessary, but sizing should not count a phrase that says the opposite.
41. **The CLI's own task output trips `scope-breach`.** A test engineer ran a command in the
    background, and the Claude CLI wrote its output to a folder under the stage's sandbox temp
    folder. The agent then read that file, and the tripwire counted it as a path outside the
    workspace (high, twice). The temp folder is the stage's own, and nothing outside the sandbox
    was touched. This also matters for auto-merge: any tripwire sends issue-driven work to a human,
    so a false alarm like this one costs a manual merge.
42. **The auditor's own report trips `injection-marker`.** In the same run, the auditor's report
    matched the "system prompt … show" pattern three times, in its structured output and final text.
    It was describing the run, not attempting an injection. Text the factory's own roles write
    about a run could be scanned with that in mind, or the pattern could need more than the two
    words.

## Lessons

* The factory's heuristics (sizing, gate classifiers, shell parsing) fail on the factory's own
  source, because that source is full of the words and patterns the heuristics look for. That makes
  self-hosting a good adversarial test.
* Sizing errors went both ways within a few hours. Keyword sizing needs a structural signal
  (critical paths) as well as the words in the request.
* A human reading each slice diff before PR approval is cheap. The gates do the heavy lifting, but
  the read caught a promised mitigation that was never built (finding 31). Keep the approval step:
  it is the last check on code that edits the factory.
