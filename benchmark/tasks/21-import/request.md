A delivery comes with a CSV file, and typing it in takes an hour. Add a command `import FILE` that adds every row, as `add` would.

```text
name,count,price,min
bolt,40,0.10,20
nut,15,,
```

## Acceptance criteria

- Given a file with a good row and a bad row, when it is imported, then the command fails and the inventory is the same as before.
- A row does what `add` does with those values, and is logged as an `add`. An empty `price` or `min` is the same as not giving it.
- If any row is wrong, nothing is imported and the exit code is 1.
- Every wrong row then gets a line on standard error that starts with its number: `row 3: …`. The header is row 1.
- A row is wrong when `add` would refuse it, when `count` or `min` isn't a whole number, or when the name is empty.
- The same item can be in several rows. Values in double quotes work, such as `"bolt, long",5,,`.
- A file that doesn't exist prints `error: …` and ends with exit code 1.

Out of scope: other columns, another order of columns and other separators.
