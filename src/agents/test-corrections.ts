// Slices whose tests were corrected after the developer reported a problem, and the PR notice for them.
import type { LedgerEvent } from '../core/ledger.ts';
import { inlineCode } from './markdown.ts';

export interface TestCorrection { sliceId: string; answer: string[] }

/** One entry per slice whose latest `slice.completed` carries a `testCorrection` list (an empty list counts). */
export function testCorrections(events: Iterable<Pick<LedgerEvent, 'type' | 'payload'>>): TestCorrection[] {
  const latest = new Map<string, unknown>();
  for (const e of events) {
    if (e.type !== 'slice.completed') continue;
    const { sliceId, testCorrection } = (e.payload ?? {}) as { sliceId?: unknown; testCorrection?: unknown };
    if (typeof sliceId === 'string') latest.set(sliceId, testCorrection);
  }
  return [...latest]
    .filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]))
    .map(([sliceId, answer]) => ({ sliceId, answer: answer.map(String) }));
}

const NOTICE_HEAD = [
  '> [!WARNING]',
  "> **Tests were changed after the developer reported a problem with them.** Check that every acceptance criterion is met. Merging this doesn't close any issue.",
];

function answerBlock({ sliceId, answer }: TestCorrection): string[] {
  const kept = answer.filter((a) => a.trim());
  const items = kept.length ? kept.map((a) => `> - ${inlineCode(a)}`) : ['> - (none)'];
  return ['>', `> The test engineer's answer for slice ${inlineCode(sliceId)}:`, '>', ...items];
}

/** The PR warning for corrected tests; agent text is inline code so it can't mention a person or close an issue. */
export function correctionNotice(corrections: TestCorrection[]): string {
  if (!corrections.length) return '';
  return [...NOTICE_HEAD, ...corrections.flatMap(answerBlock)].join('\n');
}
