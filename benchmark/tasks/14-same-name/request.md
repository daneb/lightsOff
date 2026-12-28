Typing `add Bolt 5` one day and `add bolt 5` the next leaves two items in the list. A space at the end, from copying a name,
does the same.

## Acceptance criteria

- Given 5 pieces of `bolt`, when 2 pieces of `Bolt` are added, then the list shows only `bolt: 7`.
- Upper and lower case make no difference in a name, and neither do spaces at its start or end. This goes for every command
  that takes a name.
- Names are kept and shown in lower case without those spaces, in the list as well as in the log.
- Spaces inside a name stay: `hex bolt` and `hexbolt` are two items.

Out of scope: files that already hold both spellings.
