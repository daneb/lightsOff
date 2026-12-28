Timers get stopped and started again, which leaves many small entries. Add `joinEntries(entries, maxGap)`, exported from
`src/index.js`. It joins entries of the same project on the same date when the gap between them is at most `maxGap` minutes.

A joined entry has the `start` of the first and the `end` of the last. Its `minutes` are those of its parts added up: the gap
isn't counted as work.

## Acceptance criteria

- Given 09:00-09:30 and 09:35-10:00 for Acme and a `maxGap` of 5, when they are joined, then the result is one entry of 55 minutes.
- More than two entries can be joined into one, as long as each gap is short enough. Entries that touch have a gap of 0.
- An entry of another project that starts between two entries keeps them apart.
- The notes are joined with `; `, in order. Empty notes and notes already in the list are left out.
- The entries can be passed in any order. The result is sorted by date and start.
- The entries passed in don't change.

Entries that overlap or run past midnight are out of scope.
