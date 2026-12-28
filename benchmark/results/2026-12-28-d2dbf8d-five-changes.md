# Five changes, read by a person

From the [round of 2026-12-28](../../docs/BENCHMARK.md#round-1-2026-12-28): five of its 22 passed changes, drawn at random. Hidden tests
can't say whether code is pleasant to maintain, so a person reads these and says of each whether they would merge it. The
answers don't change the score.

**Answer (2026-12-28):** lightsOff's operator would merge all five.

The draw can be repeated: these are the five passed tasks whose SHA-256 of `<commit> <task id>` sorts first. Only the source
is shown here. The agents also wrote tests for each change.

## 04-decimal-hours: Show durations as decimal hours

> Invoices need hours as a decimal number: 90 minutes is `1.50`. Give `formatDuration` an optional second argument for that.
>
> **Acceptance criteria**
>
> - Given 50 minutes, when they are written with the style `decimal`, then the result is `0.83`.
> - `formatDuration(90, { style: 'decimal' })` returns `'1.50'`: hours, rounded to two decimals, always with both decimals.
> - Without the second argument, or with `{ style: 'clock' }`, the result is the same as now, such as `1h 30m`.
> - Any other style throws a `RangeError`.
>
> Out of scope: `renderReport`, which keeps using the clock style.

Tests: 1 file changed, 26 insertions(+).

```diff
diff --git a/src/time.js b/src/time.js
index 9b310f0..0088b9b 100644
--- a/src/time.js
+++ b/src/time.js
@@ -4,8 +4,22 @@ export function toMinutes(time) {
   return hours * 60 + minutes;
 }
 
-/** `90` becomes `1h 30m`, `60` becomes `1h` and `5` becomes `5m`. */
-export function formatDuration(minutes) {
+/**
+ * Formats a duration in minutes.
+ * Style `clock` (default): `90` becomes `1h 30m`, `60` becomes `1h` and `5` becomes `5m`.
+ * Style `decimal`: hours rounded to two decimals, so `90` becomes `1.50`.
+ */
+export function formatDuration(minutes, { style = 'clock' } = {}) {
+  if (style === 'clock') return formatClock(minutes);
+  if (style === 'decimal') return formatDecimalHours(minutes);
+  throw new RangeError(`unknown duration style "${style}"`);
+}
+
+function formatDecimalHours(minutes) {
+  return (Math.round((minutes * 100) / 60) / 100).toFixed(2);
+}
+
+function formatClock(minutes) {
   const hours = Math.floor(minutes / 60);
   const rest = minutes % 60;
   if (hours === 0) return `${rest}m`;
```

## 09-tags: Tags in descriptions, and a report by tag

> Notes already hold tags, as in `Fix the login page #bug #urgent`, but nothing uses them. Add `totalsByTag(entries)`, exported
> from `src/index.js`. It returns `{ tag, minutes }` objects, largest first, and tags with equal minutes in alphabetical order.
>
> **Acceptance criteria**
>
> - Given an entry of 60 minutes with the note `Fix #bug`, when tags are added up, then the result is `[{ tag: 'bug', minutes: 60 }]`.
> - A tag is a `#` followed by one or more letters, digits, `-` or `_`. It is returned without the `#`.
> - A `#` in the middle of a word doesn't start a tag, so `issue#12` has none. After a space, a bracket or a comma it does.
> - `#Bug` and `#bug` are the same tag, returned in lower case.
> - An entry with several tags counts in full for each of them, but only once for a tag it repeats.
> - Entries without tags are left out.
> - Entries keep their notes, and `parseEntries` returns the same as now.
>
> Out of scope: changes to `renderReport` and `toCsv`.

Tests: 1 file changed, 128 insertions(+).

```diff
diff --git a/src/index.js b/src/index.js
index 26661f0..1a69c0f 100644
--- a/src/index.js
+++ b/src/index.js
@@ -1,5 +1,5 @@
 export { parseEntries } from './parse.js';
 export { formatDuration } from './time.js';
 export { roundEntries, roundMinutes } from './round.js';
-export { renderReport, totalsByDay, totalsByProject } from './report.js';
+export { renderReport, totalsByDay, totalsByProject, totalsByTag } from './report.js';
 export { toCsv } from './csv.js';
diff --git a/src/report.js b/src/report.js
index cc34e7a..fb6d304 100644
--- a/src/report.js
+++ b/src/report.js
@@ -20,6 +20,24 @@ export function totalsByDay(entries) {
     .sort((a, b) => (a.date < b.date ? -1 : 1));
 }
 
+// A tag is `#` plus letters, digits, `-` or `_`, not preceded by one of those characters.
+const TAG_PATTERN = /(?<![\p{L}\p{N}_-])#([\p{L}\p{N}_-]+)/gu;
+
+function tagsIn(note) {
+  return new Set([...(note ?? '').matchAll(TAG_PATTERN)].map((match) => match[1].toLowerCase()));
+}
+
+/** Minutes per #tag in entry notes, largest first, ties alphabetical. */
+export function totalsByTag(entries) {
+  const sums = new Map();
+  for (const entry of entries) {
+    for (const tag of tagsIn(entry.note)) sums.set(tag, (sums.get(tag) ?? 0) + entry.minutes);
+  }
+  return [...sums]
+    .map(([tag, minutes]) => ({ tag, minutes }))
+    .sort((a, b) => b.minutes - a.minutes || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
+}
+
 /** A text report by project, with a total. */
 export function renderReport(entries) {
   const rows = totalsByProject(entries).map(({ project, minutes }) => [project, minutes]);
```

## 11-csv-import: Import the CSV that export writes, without losing anything

> Add `fromCsv(text)`, exported from `src/index.js`. It turns the text that `toCsv` writes back into entries, so that
> `fromCsv(toCsv(entries))` gives entries equal to the ones that went in.
>
> Today that can't work for every note: `toCsv` writes commas, double quotes and line breaks as they are. Fix that too, in the
> usual way for CSV: such a value goes in double quotes, and a double quote inside it is written twice.
>
> **Acceptance criteria**
>
> - Given an entry with the note `Call with Ann, "Bob"`, when it is exported and imported, then the result is an equal entry.
> - Entries come back equal, with `minutes` as a number, also when a project or a note has commas, double quotes or line breaks.
> - Values that don't need quotes are still written without them.
> - Text with Windows line ends (`\r\n`) and text without a line break at the end can be read.
> - Text whose first row isn't `date,start,end,minutes,project,note` throws an error.
> - Only the header, or no entries, gives an empty array.
>
> Out of scope: other columns, other separators and reading files.

Tests: 1 file changed, 151 insertions(+).

```diff
diff --git a/src/csv.js b/src/csv.js
index 1186b4e..2803a2d 100644
--- a/src/csv.js
+++ b/src/csv.js
@@ -1,7 +1,73 @@
 const COLUMNS = ['date', 'start', 'end', 'minutes', 'project', 'note'];
+const HEADER = COLUMNS.join(',');
+
+/** A value as a CSV field: quoted, with inner quotes doubled, if it has a comma, quote or line break. */
+function quote(value) {
+  const text = String(value);
+  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
+}
 
 /** The entries as CSV, with a header row. Every row ends with a line break. */
 export function toCsv(entries) {
-  const rows = entries.map((entry) => COLUMNS.map((column) => entry[column]).join(','));
-  return [COLUMNS.join(','), ...rows].map((row) => `${row}\n`).join('');
+  const rows = entries.map((entry) => COLUMNS.map((column) => quote(entry[column])).join(','));
+  return [HEADER, ...rows].map((row) => `${row}\n`).join('');
+}
+
+/** Splits CSV text into rows of fields. Rows may end in `\n` or `\r\n`; the last may have no line break. */
+function parseRows(text) {
+  const rows = [];
+  let row = [];
+  let field = '';
+  let quoted = false;
+  for (let i = 0; i < text.length; i += 1) {
+    const char = text[i];
+    if (quoted) {
+      if (char === '"' && text[i + 1] === '"') {
+        field += '"';
+        i += 1;
+      } else if (char === '"') {
+        quoted = false;
+      } else {
+        field += char;
+      }
+    } else if (char === '"') {
+      quoted = true;
+    } else if (char === ',') {
+      row.push(field);
+      field = '';
+    } else if (char === '\n' || (char === '\r' && text[i + 1] === '\n')) {
+      if (char === '\r') i += 1;
+      row.push(field);
+      rows.push(row);
+      row = [];
+      field = '';
+    } else {
+      field += char;
+    }
+  }
+  if (quoted) throw new Error('CSV has an unclosed quoted value');
+  if (field !== '' || row.length > 0) {
+    row.push(field);
+    rows.push(row);
+  }
+  return rows;
+}
+
+/** Reads entries back from CSV text written by `toCsv`. Throws if the header row is wrong. */
+export function fromCsv(text) {
+  const [header, ...rows] = parseRows(text);
+  if (!header || header.join(',') !== HEADER || header.length !== COLUMNS.length) {
+    throw new Error(`CSV must start with the header row: ${HEADER}`);
+  }
+  return rows.map((fields, index) => {
+    if (fields.length !== COLUMNS.length) {
+      throw new Error(`CSV row ${index + 2} has ${fields.length} values, expected ${COLUMNS.length}`);
+    }
+    const entry = Object.fromEntries(COLUMNS.map((column, i) => [column, fields[i]]));
+    const minutes = Number(entry.minutes);
+    if (entry.minutes === '' || !Number.isFinite(minutes)) {
+      throw new Error(`CSV row ${index + 2} has invalid minutes: ${entry.minutes}`);
+    }
+    return { ...entry, minutes };
+  });
 }
diff --git a/src/index.js b/src/index.js
index 26661f0..14094f8 100644
--- a/src/index.js
+++ b/src/index.js
@@ -2,4 +2,4 @@ export { parseEntries } from './parse.js';
 export { formatDuration } from './time.js';
 export { roundEntries, roundMinutes } from './round.js';
 export { renderReport, totalsByDay, totalsByProject } from './report.js';
-export { toCsv } from './csv.js';
+export { fromCsv, toCsv } from './csv.js';
```

## 12-join-entries: Join entries of one project separated by a short gap

> Timers get stopped and started again, which leaves many small entries. Add `joinEntries(entries, maxGap)`, exported from
> `src/index.js`. It joins entries of the same project on the same date when the gap between them is at most `maxGap` minutes.
>
> A joined entry has the `start` of the first and the `end` of the last. Its `minutes` are those of its parts added up: the gap
> isn't counted as work.
>
> **Acceptance criteria**
>
> - Given 09:00-09:30 and 09:35-10:00 for Acme and a `maxGap` of 5, when they are joined, then the result is one entry of 55 minutes.
> - More than two entries can be joined into one, as long as each gap is short enough. Entries that touch have a gap of 0.
> - An entry of another project that starts between two entries keeps them apart.
> - The notes are joined with `; `, in order. Empty notes and notes already in the list are left out.
> - The entries can be passed in any order. The result is sorted by date and start.
> - The entries passed in don't change.
>
> Entries that overlap or run past midnight are out of scope.

Tests: 1 file changed, 137 insertions(+).

```diff
diff --git a/src/index.js b/src/index.js
index 26661f0..68552a7 100644
--- a/src/index.js
+++ b/src/index.js
@@ -3,3 +3,4 @@ export { formatDuration } from './time.js';
 export { roundEntries, roundMinutes } from './round.js';
 export { renderReport, totalsByDay, totalsByProject } from './report.js';
 export { toCsv } from './csv.js';
+export { joinEntries } from './join.js';
diff --git a/src/join.js b/src/join.js
new file mode 100644
index 0000000..ebd48f9
--- /dev/null
+++ b/src/join.js
@@ -0,0 +1,45 @@
+import { toMinutes } from './time.js';
+
+function byDateAndStart(a, b) {
+  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
+  return toMinutes(a.start) - toMinutes(b.start);
+}
+
+function canJoin(previous, next, maxGap) {
+  return (
+    previous.date === next.date &&
+    previous.project === next.project &&
+    toMinutes(next.start) - toMinutes(previous.end) <= maxGap
+  );
+}
+
+function mergeParts(parts) {
+  const first = parts[0];
+  const last = parts[parts.length - 1];
+  const notes = [...new Set(parts.map((part) => part.note).filter((note) => note !== ''))];
+  return {
+    ...first,
+    end: last.end,
+    minutes: parts.reduce((sum, part) => sum + part.minutes, 0),
+    note: notes.join('; '),
+  };
+}
+
+/**
+ * Join entries of the same project on the same date whose gap is at most
+ * `maxGap` minutes. Minutes are summed (the gap is not counted), notes are
+ * joined with `; ` without empty or repeated notes. The input is not changed;
+ * the result is sorted by date and start.
+ */
+export function joinEntries(entries, maxGap) {
+  const groups = [];
+  for (const entry of [...entries].sort(byDateAndStart)) {
+    const group = groups[groups.length - 1];
+    if (group && canJoin(group[group.length - 1], entry, maxGap)) {
+      group.push(entry);
+    } else {
+      groups.push([entry]);
+    }
+  }
+  return groups.map(mergeParts);
+}
```

## 15-low-stock: The low-stock list leaves out items exactly at their limit

> With `--min 20`, an item should be on the list from the moment 20 are left. `list --low` only shows it at 19, and by then we
> order too late.
>
> **Acceptance criteria**
>
> - Given 20 bolts and a minimum of 20, when `list --low` is run, then `bolt: 20` is shown.
> - `list --low` shows every item whose count is at or below its minimum.
> - An item without a minimum, which is a minimum of 0, is never running low, not even with a count of 0.
>
> Out of scope: changes to `list` without `--low`.

Tests: 1 file changed, 65 insertions(+).

```diff
diff --git a/src/stockroom/inventory.py b/src/stockroom/inventory.py
index 799e6ad..f319a52 100644
--- a/src/stockroom/inventory.py
+++ b/src/stockroom/inventory.py
@@ -64,7 +64,7 @@ def items(stock, low=False):
     """Names and items, by name. With `low`, only those that are running low."""
     rows = sorted(stock["items"].items())
     if low:
-        rows = [(name, item) for name, item in rows if item["count"] < item["min"]]
+        rows = [(name, item) for name, item in rows if item["min"] > 0 and item["count"] <= item["min"]]
     return rows
```
