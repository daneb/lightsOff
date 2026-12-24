import type { Spec } from '../contracts/schemas.ts';
import { inlineCode } from './markdown.ts';

/** Collapse each run of white space (newlines included) to one space, and trim. */
const collapse = (text: string) => text.replace(/\s+/g, ' ').trim();

/** A reference line as it is matched: collapsed, trimmed, with one trailing comma dropped. */
const normaliseLine = (line: string) => collapse(line).replace(/,$/, '');

const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;

/** Distinct normalised non-blank lines inside the request's fenced code blocks, in first-appearance order. */
export function referenceLines(request: string): string[] {
  const lines = new Set<string>();
  let open: string | null = null;
  for (const raw of request.split(/\r?\n/)) {
    const fence = FENCE.exec(raw);
    if (open === null) {
      if (fence) open = fence[1];
      continue;
    }
    if (fence && fence[1][0] === open[0] && fence[1].length >= open.length && !fence[2].trim()) {
      open = null;
      continue;
    }
    const line = normaliseLine(raw);
    if (line) lines.add(line);
  }
  return [...lines];
}

function stringValues(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringValues);
  if (value && typeof value === 'object') return Object.values(value).flatMap(stringValues);
  return [];
}

/** The request's reference lines that are not a substring of the spec's normalised text. */
export function missingReference(request: string, spec: Spec): string[] {
  const text = collapse(stringValues(spec).join('\n'));
  return referenceLines(request).filter((line) => !text.includes(line));
}

/** The note appended to the spec review message when reference lines are missing; empty when none are. */
export function missingReferenceNote(missing: string[], total: number): string {
  if (!missing.length) return '';
  const items = missing.slice(0, 5).map((line) => `- ${line.includes('`') ? inlineCode(line) : `\`${line}\``}`);
  if (missing.length > 5) items.push(`- and ${missing.length - 5} more`);
  return `\n\n**${missing.length} of ${total} reference lines from the request are not in this spec.** Later agents see only the spec. Missing:\n${items.join('\n')}`;
}
