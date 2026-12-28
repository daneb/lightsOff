const COLUMNS = ['date', 'start', 'end', 'minutes', 'project', 'note'];

/** The entries as CSV, with a header row. Every row ends with a line break. */
export function toCsv(entries) {
  const rows = entries.map((entry) => COLUMNS.map((column) => entry[column]).join(','));
  return [COLUMNS.join(','), ...rows].map((row) => `${row}\n`).join('');
}
