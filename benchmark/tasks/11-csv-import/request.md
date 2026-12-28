Add `fromCsv(text)`, exported from `src/index.js`. It turns the text that `toCsv` writes back into entries, so that
`fromCsv(toCsv(entries))` gives entries equal to the ones that went in.

Today that can't work for every note: `toCsv` writes commas, double quotes and line breaks as they are. Fix that too, in the
usual way for CSV: such a value goes in double quotes, and a double quote inside it is written twice.

## Acceptance criteria

- Given an entry with the note `Call with Ann, "Bob"`, when it is exported and imported, then the result is an equal entry.
- Entries come back equal, with `minutes` as a number, also when a project or a note has commas, double quotes or line breaks.
- Values that don't need quotes are still written without them.
- Text with Windows line ends (`\r\n`) and text without a line break at the end can be read.
- Text whose first row isn't `date,start,end,minutes,project,note` throws an error.
- Only the header, or no entries, gives an empty array.

Out of scope: other columns, other separators and reading files.
