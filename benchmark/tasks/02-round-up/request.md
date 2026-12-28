`roundMinutes(60, 15, 'up')` returns 75. An hour is already a multiple of 15 minutes, so it should stay 60.

## Acceptance criteria

- Given 60 minutes and a step of 15, when they are rounded `up`, then the result is 60.
- With the mode `up`, minutes that are already a multiple of the step stay as they are, and so do 0 minutes.
- Any other number of minutes still goes up to the next step.
- `roundEntries` gives the same results, because customers are billed from it.

Out of scope: the modes `nearest` and `down`, which are right as they are.
