Notes already hold tags, as in `Fix the login page #bug #urgent`, but nothing uses them. Add `totalsByTag(entries)`, exported
from `src/index.js`. It returns `{ tag, minutes }` objects, largest first, and tags with equal minutes in alphabetical order.

## Acceptance criteria

- Given an entry of 60 minutes with the note `Fix #bug`, when tags are added up, then the result is `[{ tag: 'bug', minutes: 60 }]`.
- A tag is a `#` followed by one or more letters, digits, `-` or `_`. It is returned without the `#`.
- A `#` in the middle of a word doesn't start a tag, so `issue#12` has none. After a space, a bracket or a comma it does.
- `#Bug` and `#bug` are the same tag, returned in lower case.
- An entry with several tags counts in full for each of them, but only once for a tag it repeats.
- Entries without tags are left out.
- Entries keep their notes, and `parseEntries` returns the same as now.

Out of scope: changes to `renderReport` and `toCsv`.
