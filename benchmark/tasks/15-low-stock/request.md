With `--min 20`, an item should be on the list from the moment 20 are left. `list --low` only shows it at 19, and by then we
order too late.

## Acceptance criteria

- Given 20 bolts and a minimum of 20, when `list --low` is run, then `bolt: 20` is shown.
- `list --low` shows every item whose count is at or below its minimum.
- An item without a minimum, which is a minimum of 0, is never running low, not even with a count of 0.

Out of scope: changes to `list` without `--low`.
