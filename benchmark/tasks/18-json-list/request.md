Other scripts want to read the inventory without depending on the file. Add `--json` to `list`.

## Acceptance criteria

- Given 5 bolts of 0.10, when `list --json` is run, then the output is a JSON array with one object.
- `list --json` prints one JSON array and nothing else, with an object for each item, in the same order as `list`.
- Each object has `name`, `count`, `price`, `min` and `pack`. The price is text with two decimals, such as `"0.10"`, and the
  others are numbers.
- It can be combined with `--low`, and then has only what is running low.
- Without items it prints an empty array.
- `list` without `--json` is the same as now.

Out of scope: JSON for the other commands.
