People sometimes book the same time twice. Add `findOverlaps(entries)`, exported from `src/index.js`, so that a timesheet can
be checked before it is sent.

It returns an array of pairs `[first, second]`, one for every two entries that share at least one minute on the same date.

## Acceptance criteria

- Given 09:00-11:00 and 10:00-12:00 on the same date, when overlaps are looked for, then the result is one pair.
- Two entries that only touch, such as 09:00-10:00 and 10:00-11:00, don't overlap.
- One entry inside another does count, and so do two entries with the same times. The project makes no difference.
- Three entries that all overlap each other give three pairs.
- The entries can be in any order. In each pair, the entry that starts earlier comes first. The order of the pairs doesn't
  matter.
- The pairs hold the same objects that were passed in, unchanged.

Entries that run past midnight are out of scope.
