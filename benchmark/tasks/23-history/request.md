`log` prints every change since the beginning, which is far too much at the end of a month. Add the options `--from DATE` and
`--to DATE`, with dates written like `2026-03-02`.

## Acceptance criteria

- Given changes on 1, 2 and 3 March, when `log --from 2026-03-02` is run, then the last two are shown.
- `log --from 2026-03-01 --to 2026-03-31` shows the changes of March, including those on the first and the last day.
- Either option can be left out, and then there is no limit on that side.
- The lines and their order are the same as now.
- A date that doesn't exist, such as `2026-02-30`, or isn't a date at all is a mistake like the others: `error: …` on standard
  error, exit code 1, and no output. So is a `--from` that is later than `--to`.
- If there are no changes in between, nothing is printed and the exit code is 0.

Out of scope: times of day, and other ways to write a date.
