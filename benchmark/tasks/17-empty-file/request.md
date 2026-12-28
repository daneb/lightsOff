After a full disk, `stock.json` was left empty. Since then every command ends with a Python traceback (`JSONDecodeError`), even
`add`. An empty file should be treated as an inventory without items.

## Acceptance criteria

- Given an empty `stock.json`, when `list` is run, then it prints nothing and ends with exit code 0.
- A file that is empty, or has only spaces and line breaks, is treated as if there was no file yet. `add` then writes a normal
  one.
- A file with anything else that isn't valid JSON must still fail, and must stay as it is. It may hold data someone can rescue.

Out of scope: repairing broken files.
