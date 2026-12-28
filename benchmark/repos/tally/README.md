# tally

Reads time entries from plain text and reports on them. No dependencies.

```text
# Monday
2026-03-02 09:00-10:30 Acme: Fix the login page
2026-03-02 10:45-12:00 Globex: Planning
```

```js
import { parseEntries, renderReport } from 'tally';

console.log(renderReport(parseEntries(text)));
```

## Functions

| Function | What it does |
|---|---|
| `parseEntries(text)` | Reads entries, one per line. Skips empty lines and lines that start with `#` |
| `formatDuration(minutes)` | `90` becomes `1h 30m` |
| `roundMinutes(minutes, step, mode)` | Rounds to a step. The mode is `nearest` (default), `up` or `down` |
| `roundEntries(entries, step, mode)` | Copies of the entries, with their minutes rounded |
| `totalsByProject(entries)` | Minutes per project, largest first |
| `totalsByDay(entries)` | Minutes per day, earliest first |
| `renderReport(entries)` | A text report by project, with a total |
| `toCsv(entries)` | The entries as CSV |

An entry is a plain object: `{ date, start, end, minutes, project, note }`. Dates look like `2026-03-02` and times
like `09:00`. No function changes the entries it is given.
