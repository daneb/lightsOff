# Benchmark

How often does lightsOff get a small task right, with nobody helping? [docs/BENCHMARK.md](../docs/BENCHMARK.md) explains the
benchmark and its rules.

| Path | What it is |
|---|---|
| `repos/` | The two starting repos, `tally` (JavaScript) and `stockroom` (Python). They have bugs on purpose |
| `tasks/<id>/request.md` | What the factory is given |
| `tasks/<id>/hidden.test.js` or `test_hidden.py` | The tests that decide whether the result is right. Agents never see them |
| `tasks/<id>/solution.patch` | A correct solution |
| `tasks/<id>/task.json` | The title, and wrong solutions: the correct one with a piece of text replaced |
| `tasks.ts` | Reads the tasks and prepares the repos |
| `check.ts` | Checks that the tasks are fair. Runs no agents and costs nothing |
| `run.ts` | Runs a round. **Costs money**, unless you rehearse with `--pretend` |
| `pretend.ts` | Agents that know the answers, for `--pretend` |
| `mutate.ts`, `sandboxed-test.ts`, `tools/` | Put small faults in the lines a run changed, and count how many the agents' own tests catch |

```bash
node benchmark/check.ts                 # every task
node benchmark/check.ts 08-weekly-totals
```

It needs [uv](https://docs.astral.sh/uv/) for the Python repo.

## Running a round

```bash
node benchmark/run.ts --pretend --jobs 4                      # a rehearsal: free, a minute or two
node benchmark/run.ts --max-usd 5 01-midnight 13-remove-too-many
node benchmark/run.ts --out round.json                        # all tasks. Again with the same file: continues it
```

* The rehearsal has agents that answer right, answer wrong, do nothing, ask a question or hit a usage limit, and checks that
  each gets the verdict it deserves. Run it after a change to the benchmark.
* A round stops when a usage limit is reached, or once `--max-usd` (40) is spent. Tasks that are already running then finish,
  so it can go over by a few dollars.
* A result is about one version of lightsOff: commit your changes first. A round can't continue on another version.
* Before the first task, it checks that neither an agent nor the code it tests can read a hidden test. If one can, it stops.
* The first run downloads the two mutation testing tools into `tools/`, at the versions their lockfiles name.

## Changing or adding a task

* Give `request.md` at least one criterion in the form "Given …, when …, then …", and say what is out of scope. Without those,
  lightsOff asks a question, which counts as a failed task.
* Put `// > ` or `# > ` and the words of the request above each hidden test. A test for something the request doesn't say is
  unfair.
* Add at least three wrong solutions that someone could plausibly write. Each must fail a hidden test.
* Don't fix the bugs in `repos/`: they are what the tasks are about.
* After a round has started, a changed task needs a new round.
