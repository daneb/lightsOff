import { toMinutes } from './time.js';

const LINE = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})-(\d{2}:\d{2})\s+([^:]+):(.*)$/;

/**
 * Reads entries, one per line: `2026-03-02 09:00-10:30 Acme: Fix the login page`.
 * Skips empty lines and lines that start with `#`. Throws an error that names the first line it can't read.
 */
export function parseEntries(text) {
  const entries = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = LINE.exec(line);
    if (!match) throw new Error(`line ${index + 1}: can't read "${line}"`);
    const [, date, start, end, project, note] = match;
    entries.push({
      date,
      start,
      end,
      minutes: toMinutes(end) - toMinutes(start),
      project: project.trim(),
      note: note.trim(),
    });
  }
  return entries;
}
