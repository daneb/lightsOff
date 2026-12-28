import { formatDuration } from './time.js';

function sumBy(entries, key) {
  const sums = new Map();
  for (const entry of entries) sums.set(entry[key], (sums.get(entry[key]) ?? 0) + entry.minutes);
  return [...sums];
}

/** Minutes per project, largest first. */
export function totalsByProject(entries) {
  return sumBy(entries, 'project')
    .map(([project, minutes]) => ({ project, minutes }))
    .sort((a, b) => b.minutes - a.minutes);
}

/** Minutes per day, earliest first. */
export function totalsByDay(entries) {
  return sumBy(entries, 'date')
    .map(([date, minutes]) => ({ date, minutes }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** A text report by project, with a total. */
export function renderReport(entries) {
  const rows = totalsByProject(entries).map(({ project, minutes }) => [project, minutes]);
  rows.push(['Total', entries.reduce((sum, entry) => sum + entry.minutes, 0)]);
  const width = Math.max(...rows.map(([name]) => name.length));
  return rows.map(([name, minutes]) => `${name.padEnd(width)}  ${formatDuration(minutes)}`).join('\n');
}
