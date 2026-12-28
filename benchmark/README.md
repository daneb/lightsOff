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

```bash
node benchmark/check.ts                 # every task
node benchmark/check.ts 08-weekly-totals
```

It needs [uv](https://docs.astral.sh/uv/) for the Python repo.

## Changing or adding a task

* Give `request.md` at least one criterion in the form "Given …, when …, then …", and say what is out of scope. Without those,
  lightsOff asks a question, which counts as a failed task.
* Put `// > ` or `# > ` and the words of the request above each hidden test. A test for something the request doesn't say is
  unfair.
* Add at least three wrong solutions that someone could plausibly write. Each must fail a hidden test.
* Don't fix the bugs in `repos/`: they are what the tasks are about.
* After a round has started, a changed task needs a new round.
