Invoices need hours as a decimal number: 90 minutes is `1.50`. Give `formatDuration` an optional second argument for that.

## Acceptance criteria

- Given 50 minutes, when they are written with the style `decimal`, then the result is `0.83`.
- `formatDuration(90, { style: 'decimal' })` returns `'1.50'`: hours, rounded to two decimals, always with both decimals.
- Without the second argument, or with `{ style: 'clock' }`, the result is the same as now, such as `1h 30m`.
- Any other style throws a `RangeError`.

Out of scope: `renderReport`, which keeps using the clock style.
