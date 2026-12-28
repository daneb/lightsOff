Two projects with the same number of minutes appear in the order their entries were written. After sorting the file by hand, the
same week gives a different report, and comparing two reports shows changes that aren't there.

## Acceptance criteria

- Given entries of 60 minutes for Globex and then Acme, when they are added up, then Acme comes first.
- `totalsByProject` puts projects with equal minutes in alphabetical order. The largest total still comes first.
- The result doesn't depend on the order of the entries. The same goes for `renderReport`.

Out of scope: names that differ only in upper and lower case.
