// Markdown helpers that show untrusted text exactly, on one line.

/** Each run of white space that contains a line break becomes one space. */
export const oneLine = (text: string) => text.replace(/\s+/g, (run) => (/[\r\n]/.test(run) ? ' ' : run));

/** `text` as Markdown inline code that shows exactly that text, on one line. */
export function inlineCode(text: string): string {
  const line = oneLine(text);
  if (!line) return '';
  const longest = Math.max(0, ...(line.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const backtickEdge = line.startsWith('`') || line.endsWith('`');
  const spaceEdges = line.startsWith(' ') && line.endsWith(' ') && /[^ ]/.test(line);
  const pad = backtickEdge || spaceEdges ? ' ' : '';
  return `${fence}${pad}${line}${pad}${fence}`;
}

/** The same for a cell of a table: a pipe is written as `\|`, which GitHub shows as a pipe, also inside code. */
export function codeCell(text: string): string {
  return inlineCode(text).replaceAll('|', '\\|');
}
