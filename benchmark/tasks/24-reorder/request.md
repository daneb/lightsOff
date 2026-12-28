Every week someone works out by hand which items are below their minimum and how many packs to buy. Add a command `reorder` that
prints that list.

## Acceptance criteria

- Given 5 bolts, a minimum of 20 and a pack of 10, when `reorder` is run, then it prints `bolt: 2 packs (20)`.
- It has a line for every item with a count below its minimum, sorted by name: `bolt: 2 packs (20)`. The number in brackets is
  the number of pieces in those packs.
- The number of packs is the smallest that brings the count to the minimum or above.
- One pack is written as `nut: 1 pack (50)`.
- An item exactly at its minimum isn't in the list.
- With nothing to reorder it prints `nothing to reorder`. The exit code is 0 either way.
- The inventory and the log don't change.

Out of scope: placing the order, and changing the inventory.
