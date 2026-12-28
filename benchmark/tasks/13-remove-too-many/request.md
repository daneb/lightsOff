With 5 bolts in stock, `remove bolt 6` works and the list then shows `bolt: -1`. Nobody can take out what isn't there.

## Acceptance criteria

- Given 5 bolts, when 6 are removed, then the command fails and there are still 5 bolts.
- Removing more pieces than there are is a mistake like the others: it prints `error: …` to standard error, ends with exit code 1
  and changes nothing.
- Removing every piece still works. The item stays in the list, with a count of 0.

Out of scope: files that already hold a negative count.
