Pieces promised to a customer are still on the shelf, but nobody else may take them. Add two commands: `reserve NAME COUNT` and
`release NAME COUNT`.

What is available is the count minus what is reserved.

## Acceptance criteria

- Given 40 bolts of which 15 are reserved, when 30 are removed, then the command fails and nothing changes.
- `reserve` fails if fewer pieces are available. `release` fails if fewer are reserved. `remove` fails if fewer are available.
- Those failures are like the others: `error: …` on standard error, exit code 1, and nothing changes. So are an unknown item and
  a count below 1.
- `list` shows the full count and adds the reserved pieces if there are any: `bolt: 40 (15 reserved)`.
- `list --low` and `value` keep using the full count.
- `log` shows both commands, such as `2026-03-02 reserve bolt 15`.
- Files written before this version still work.

Out of scope: who a reservation is for, and when it ends.
