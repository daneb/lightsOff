After six hours of work a break of 30 minutes is required, and it isn't paid. Add `paidByDay(entries, options)`, exported from
`src/index.js`. Like `totalsByDay`, it returns `{ date, minutes }` objects, earliest first, but with the break taken off.

The options are `after` (360 by default) and `minutes` (30 by default), both in minutes.

## Acceptance criteria

- Given a day of 480 minutes, when the break is taken off, then 450 minutes are left.
- A day with more than `after` minutes of work has `minutes` taken off.
- The break never takes a day below `after`: 365 minutes become 360, not 335.
- A day with exactly `after` minutes, or less, stays as it is.
- What counts is the whole day, not each entry.
- Each option can be given without the other. An `after` of 0 works.

Out of scope: a second break on very long days, and changes to `totalsByDay`.
