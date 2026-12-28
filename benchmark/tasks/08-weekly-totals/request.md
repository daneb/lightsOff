Add `totalsByWeek(entries, options)`, exported from `src/index.js`. It returns `{ week, minutes }` objects, earliest first,
where `week` is the date of the first day of that week.

For example, an entry on Wednesday 2026-03-04 belongs to the week `2026-03-02`, which is a Monday.

## Acceptance criteria

- Given entries on 2026-03-04 and 2026-03-06, when they are added up, then both are in the week `2026-03-02`.
- Weeks start on Monday. With `{ weekStart: 'sunday' }` they start on Sunday, and `'monday'` can also be given.
- Any other `weekStart` throws a `RangeError`.
- A week can run across the end of a month or a year: 2027-01-01 is in the week `2026-12-28`.
- Weeks without entries are left out.
- The result is the same in every time zone of the computer.

Out of scope: week numbers, and changes to `renderReport`.
