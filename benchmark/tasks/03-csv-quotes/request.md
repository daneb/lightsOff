A note such as `Call with Ann, Bob` ends up in two columns when the CSV is opened in a spreadsheet. `toCsv` writes every value
as it is.

## Acceptance criteria

- Given an entry with the note `Call with Ann, Bob`, when it is exported, then its row ends with `"Call with Ann, Bob"`.
- A value that has a comma, a double quote or a line break (`\n` or `\r`) is put in double quotes.
- A double quote inside such a value is written twice, so `the "big" one` becomes `"the ""big"" one"`.
- This goes for every column, project names included.
- Every other value is written without quotes, as it is now.

Out of scope: reading CSV, and other separators.
