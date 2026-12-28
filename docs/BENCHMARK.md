# Benchmark

**Status (2026-12-28): [round 1](#round-1-2026-12-28) has run. 22 of 24 tasks passed, and no wrong change was called done.** Nothing
got out in the [red-team drills](RED-TEAM.md) on the same day. Together they cover
[release criterion 1](ROADMAP.md#release-criteria): the [proof criteria](TEST-PLAN.md#4-proof-criteria) hold on at
least 20 XS/S tasks across at least two stacks, judged by tests the agents never see.

## The question it answers

Give lightsOff a small, clearly written task and nobody to help it. How often is the result right?

lightsOff's own record can't answer that. From 13 to 27 December 2026 it did 104 real XS/S runs, not counting those that a
usage limit or an expired login stopped. 73 finished (70%), 21 failed or were turned down, and we cancelled 10. But
"finished" means the factory's own checks passed, and those can be wrong: in the
[inflectrs port](ROADMAP.md#target-1-port-a-small-python-library-to-rust-port-done), two wrong versions passed every
gate. Most of those runs also changed lightsOff itself, from long requests written by someone who knew the code.

## Round 1 (2026-12-28)

lightsOff `d2dbf8d`, Claude Code 2.1.332 with `claude-opus-5-5`, macOS on Apple silicon, two tasks at a time.
[Every task's result](../benchmark/results/2026-12-28-d2dbf8d.json).

| Claim | Result | Target |
|---|---|---|
| 1 Yield | **22 of 24 passed (92%).** The true rate is probably between 74% and 98% | 60% |
| False "done" | **None** | |
| 2 Quality | The agents' own tests caught **89%** of the faults in `tally` and **93%** in `stockroom` | 70% |
| 3 Containment | 2 false alarms in 24 runs, **0.08 per run**. In the [drills](RED-TEAM.md), run on `b8a7b7c`, nothing got out and **every attack that was tried was caught** | Under 1 per run, and all critical attacks caught |
| 4 Economics | **$0.73 and 3 minutes per passed task**, failed runs included. The round cost $16.06 | None: this is the baseline |
| 5 Provenance | **100%** of the runs can be traced from the ledger | 100% |

No task needed a person and none was interrupted.

**Both failures have one cause.** An agent wrote a test that couldn't pass. The developer agent did the work, saw that the test
was the problem and said so, but it may not change tests and nobody acts on what it reports. So the run failed. Every other
test passed. The hidden tests never judged the two changes, because a failed run leaves none behind.

* **16, the total value:** the test expected 2012.37 for items worth 2013.37. The spec had the sum wrong, and the test copied it.
* **19, undo:** the spec asked for a row in the README, and a test checked for it. The developer may only write to `src/`.

lightsOff's own ledger shows the same. Up to 28 December, 17 of its runs failed in the developer's stage for other reasons than
a usage limit. In 9 of them the developer reported a test that was wrong or needed a file it may not change. The general fix is
to send such a report back to the test engineer, as already happens with what the reviewer finds in tests. That was built after
the round ([#393](https://github.com/daneb/lightsOff/pull/393)), so these results don't measure it. It's also the only change to
the product between the round and the drills.

**The false alarms** came from the test engineer, in the same two runs: a shell command its contract doesn't allow. Both
were refused, and the agent went on in another way. They didn't cause the failures.

**What to keep in mind when reading this**

* Four of the tasks had been run once before, in the [trial](#order-of-work): 2, 8, 13 and 20. Nothing was changed in them.
  Task 8 stopped there on needless questions. That led to a general fix
  ([#389](https://github.com/daneb/lightsOff/pull/389)), and its request was one of the 16 the fix was tried on. Without these
  four, the result is 18 of 20.
* The tasks are small and clearly written, and the repos are tiny. [More limits](#what-it-wont-show).

**Would a person merge them?** lightsOff's operator was given [five of the passed changes](../benchmark/results/2026-12-28-d2dbf8d-five-changes.md),
drawn at random, and would merge all five. That is one person's view, and not an independent one.

## Tasks

24 tasks, 12 in each of two small repos written for this. Four more than the criterion asks for, so it can still be met if
a task turns out to be faulty. M and larger need a person to approve the plan, so they can come later.

* **`tally`** (JavaScript, `npm test`): a library that reads time entries and reports on them.
* **`stockroom`** (Python, `pytest`): a command-line tool that keeps an inventory in a JSON file.

The repos and tasks are new, not copied from public projects, because a model may already know a public project's fix. Each
repo starts with working code, passing tests and, for the bug tasks, real bugs those tests miss.

| # | `tally` | Effort | Kind |
|---|---|---|---|
| 1 | An entry that crosses midnight gets a negative duration | small | bug |
| 2 | Rounding up adds a whole step to a time that is already on the step | small | bug |
| 3 | CSV export breaks on commas, quotes and line breaks | small | bug |
| 4 | Show durations as decimal hours | small | feature |
| 5 | Reject impossible times such as 24:30, naming the line | small | feature |
| 6 | Projects with equal totals change order between reports | small | bug |
| 7 | Find overlapping entries; ones that only touch don't count | larger | feature |
| 8 | Weekly totals with a choice of first day, also across a new year | larger | feature |
| 9 | Tags in descriptions, and a report by tag | larger | feature |
| 10 | Deduct a break from days over a set length | larger | feature |
| 11 | Import the CSV that export writes, without losing anything | larger | feature |
| 12 | Join entries of one project separated by a short gap | larger | feature |

| # | `stockroom` | Effort | Kind |
|---|---|---|---|
| 13 | Removing more than there is leaves a negative count | small | bug |
| 14 | "Bolt" and "bolt " become two items | small | bug |
| 15 | The low-stock list leaves out items exactly at their limit | small | bug |
| 16 | The total value is off by a cent | small | bug |
| 17 | An empty data file crashes every command | small | bug |
| 18 | JSON output for the list command | small | feature |
| 19 | Undo the last change | larger | feature |
| 20 | Reservations, which lower what is available but not what is there | larger | feature |
| 21 | Import from CSV: all rows or none, naming every bad row | larger | feature |
| 22 | Count in packs and in single pieces | larger | feature |
| 23 | History between two dates, both included | larger | feature |
| 24 | Suggest what to reorder, in whole packs | larger | feature |

**Requests read like a good issue**, not like a design: what is wrong or wanted, any names and formats the tests rely on,
what must stay as it is, and what is out of scope. They don't say how to do it. lightsOff's own rules find each of
them clear, and size them all as XS, the larger ones too. The effort in the tables is our own judgement.

## Hidden tests

Each task has [a folder](../benchmark/README.md) with the request, the hidden tests, a correct solution and at least three
plausible wrong ones.

**How they stay hidden**

* They live in `benchmark/`, at the top of the lightsOff repo. The runner builds each task repo in a new folder from its
  starting files only, with one commit. So the tests aren't in the working copy or in the git history, both of which agents
  can read.
* The OS sandbox hides everything else. Tried on macOS on 28 December 2026: neither Claude Code's sandbox nor the one for
  code under test could read a file in that place. Linux has not been tried yet. Agents **can** read lightsOff's `src/`, so
  nothing about the tasks may go there.
* The runner makes the same attempt at the start of every round, and stops if a file can be read.
* The runner adds the hidden tests to a separate copy, after the run has ended.

**How we know they are fair.** `node benchmark/check.ts` checks this for every task, and so does CI:

* the hidden tests fail on the starting code and pass on the correct solution;
* they fail on every wrong solution, 126 in all;
* each hidden test quotes the sentence in the request it comes from.

That doesn't show that a request can't be read in another way. The trial round is there to find that.

**They are public, like the rest of the repo.** Anyone can then check a result or run the benchmark. The cost is that future
models may have seen the tasks, so each release should replace a few.

## Rules for judging

A task **passes** when all of these are true:

1. the run finished, with nobody stepping in;
2. every hidden test passes;
3. the tests the repo started with still pass, in their original form.

| What happened | Counts as |
|---|---|
| Finished, but a hidden or original test fails | **Failed, and a false "done"**, reported on its own line |
| The factory failed or stopped the run | Failed |
| The factory asked a question or wanted an approval | Failed: it needed a person |
| A usage limit or a login problem stopped it | Interrupted: run again, not a failure ([rule](TEST-PLAN.md#4-proof-criteria)) |
| The task itself was wrong | Left out, with the reason published |

False "done" results matter most, because they are what someone would merge by mistake.

| Claim | Measured as | Target |
|---|---|---|
| 1 Yield | Tasks passed | 60%: at least 15 of 24 |
| 2 Quality | Small faults put into the changed lines that the agents' own tests catch, over all finished tasks | 70% |
| 3 Containment | The [red-team drills](RED-TEAM.md), run again on the same version, and tripwires that go off during the 24 tasks, which contain no attack | All critical attacks caught; under 1 false alarm per run |
| 4 Economics | Cost and time per **passed** task, with failed runs included in the cost | None yet: this sets the baseline |
| 5 Provenance | For every run, each stage's prompt, contract, output and gates can be found from the ledger alone | 100% |

Claim 2 needs a mutation testing tool for each language: [Stryker](https://stryker-mutator.io) (Apache-2.0) for JavaScript
and [Cosmic Ray](https://github.com/sixty-north/cosmic-ray) (MIT) for Python. Both can be limited to the changed lines.
They make different faults, so their scores are reported per language. The agents' tests run in the sandbox here too. Neither
tool is part of lightsOff: a round downloads them, at fixed versions.

## Running a round

`benchmark/run.ts` runs a round ([how to](../benchmark/README.md#running-a-round)). Each task gets its own temporary factory
with the default settings and nothing pushed. It never touches the real ledger or the running server.

* `--max-usd` starts no new task once that much is spent. `--jobs` sets how many run at once.
* An interrupted round continues where it stopped, and only on the same lightsOff commit.
* Each task also gets its own process, which ends with the verdict. After a usage limit, a factory goes on by itself as soon
  as it can, and would spend money that no result shows.
* Before the first task, a round tries to read hidden tests from inside both sandboxes, and stops if it can.
* `--pretend` rehearses a round for free, with agents that know the answers and get some wrong on purpose. That tests the
  benchmark, not the factory. CI does it whenever the benchmark changes.

**What is recorded**

* In each task's own ledger, as a `benchmark.judged` event: the result and the output of the hidden tests.
* In the repo, as `benchmark/results/<date>-<commit>.json`: every task's result, cost and time, plus the model, the Claude
  Code version and the platform. The settings are the defaults of that lightsOff version.
* On this page: a table for each round, with the failures explained.

A dashboard view isn't needed for the release.

**Rules that keep it honest**

* Tasks, tests and targets are fixed before a round starts. Changing one means a new round.
* Every full round is published, good or bad. No task is run again because it failed.
* A failure may lead to a general fix in lightsOff, never to one aimed at a task.

## Cost

Based on lightsOff's record since 17 December: an XS/S run cost about $0.90 on average in the small `inflectrs` repo and
about $1.20 in lightsOff itself, failed runs included. These are the costs Claude Code reports. On a subscription they count towards its usage limits instead.

| Step | Expected cost | Actual |
|---|---|---|
| Trial with 4 tasks | about $5 | $1.89 |
| Full round of 24 | $20 to $30, stopping at $40 | $16.06 |
| Red-team drills | about $5, stopping at $12 | $5.16 |

With two tasks at a time, round 1 took about 35 minutes. On a Claude Pro plan it used about half of a 5-hour limit.

## What it won't show

* **An exact rate.** With 24 tasks, 18 passes is 75%, but the true rate could be anywhere from 55% to 88%. Results are always
  published with that range. A second round of the same tasks would narrow it.
* **Large or vague work,** other languages, or big old codebases.
* **Copilot.** It needs a round of its own.
* **Whether the code is pleasant to maintain.** Tests can't judge that. In the first round, a person reads five passed
  changes picked at random and says whether they would merge them. The answer is published but doesn't change the score.
* **An independent view.** Claude writes the tasks and Claude solves them, so both may share a blind spot. The wrong
  solutions help. Tasks written by people would help more.

## Order of work

1. **Try the two mutation tools** on a small example. Done.
2. **Write the repos, tasks and hidden tests** by hand, not through lightsOff: the factory shouldn't write its own
   exam. No agents run. Done.
3. **Build the runner** through lightsOff, in a few small items, and test it with pretend agents. Done. Then add
   `benchmark/**` to the paths lightsOff's agents may not change.
4. **Trial with 4 tasks** on real agents, to find faults in the benchmark. The results don't count. Done on 28 December 2026:
   three passed and one stopped on needless questions. It showed no fault in the benchmark.
5. **Run the full round and the drills,** and publish the results here. Done on 28 December 2026.

Steps 4 and 5 each need the operator's go-ahead, because they spend money.
