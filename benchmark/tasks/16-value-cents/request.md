One lamp of 19.99 gives a `value` of 19.98. With a hundred lamps the total is a whole euro too low, so it doesn't match the
bookkeeping.

## Acceptance criteria

- Given one lamp of 19.99, when `value` is run, then it prints `19.99`.
- `value` is exact for every price that `add` accepts, for any count.
- It is still printed with two decimals and without separators, such as `13.50` or `1999.00`.

Out of scope: currencies, and prices with more than two decimals, which `add` already refuses.
