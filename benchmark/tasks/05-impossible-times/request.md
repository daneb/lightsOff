`parseEntries` reads `2026-03-02 24:30-25:00 Acme: Call` without complaint and counts half an hour. A typing mistake like that
should be reported, as a line it can't read already is.

## Acceptance criteria

- Given a line with `09:00-24:00`, when it is read, then an error says that `24:00` is not a time.
- Hours go from 00 to 23 and minutes from 00 to 59. Anything else throws an error, for the start as well as for the end.
- The message names the line and the time, for example `line 3: "24:30" is not a time`. Lines are counted as they are now,
  with empty lines and comments included.
- Every entry with possible times is read as before.

Out of scope: impossible dates, and an end before the start.
