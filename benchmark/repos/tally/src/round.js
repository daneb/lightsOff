const MODES = {
  nearest: (minutes, step) => Math.round(minutes / step) * step,
  up: (minutes, step) => (Math.floor(minutes / step) + 1) * step,
  down: (minutes, step) => Math.floor(minutes / step) * step,
};

/** Rounds to a multiple of `step`. A time halfway between two steps goes up with `nearest`. */
export function roundMinutes(minutes, step, mode = 'nearest') {
  if (!Object.hasOwn(MODES, mode)) throw new RangeError(`unknown rounding mode "${mode}"`);
  if (!Number.isInteger(step) || step < 1) throw new RangeError('the step must be a whole number of minutes');
  return MODES[mode](minutes, step);
}

/** Copies of the entries, with their minutes rounded. */
export function roundEntries(entries, step, mode) {
  return entries.map((entry) => ({ ...entry, minutes: roundMinutes(entry.minutes, step, mode) }));
}
