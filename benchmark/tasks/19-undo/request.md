A typing mistake such as `add bolt 400` instead of `add bolt 40` can only be corrected by hand. Add a command `undo` that takes
back the last `add` or `remove`.

## Acceptance criteria

- Given 5 bolts to which 3 were added, when `undo` is run, then there are 5 bolts again.
- After `undo` the item is exactly as it was before that change: its count, price, minimum and pack.
- If that change created the item, the item is gone.
- The change also disappears from `log`. A second `undo` takes back the change before it, and so on.
- With nothing to undo it prints `error: …` to standard error, ends with exit code 1 and changes nothing.
- Changes made before this version may be impossible to undo. That is the same kind of error, and it must not damage the file.

Out of scope: redoing what was undone.
