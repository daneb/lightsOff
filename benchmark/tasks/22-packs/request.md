We buy and count bolts by the pack, but the program only knows pieces. The size of a pack is already kept (`--pack`). Add an
option `--packs` to `add`, `remove` and `list` that uses it.

## Acceptance criteria

- Given bolts with a pack of 10, when `add bolt 3 --packs` is run, then there are 30 more bolts.
- With `--packs`, the count given to `add` and `remove` is in packs. `remove bolt 2 --packs` takes out 20 pieces if a pack has
  10.
- If `add` gets `--pack` as well, that new size is the one that counts, also for a new item.
- `list --packs` shows full packs and what is left over, always both: `bolt: 4 packs + 3` or `bolt: 0 packs + 5`. For exactly one
  pack it is `bolt: 1 pack + 0`.
- An item with a pack of 1 is shown as it is without `--packs`.
- The file and `log` keep counting pieces.

Out of scope: changes to `list` without `--packs`.
