import { readFileSync, statSync, writeFileSync } from 'node:fs';
import type { MistakePlan } from '../contracts/schemas.ts';
import { riskyCodeScan, secretScan, surfaceDelta } from '../safety/scanners.ts';
import { matchAny } from '../safety/tripwires.ts';
import type { ExecResult } from '../sandbox/exec.ts';
import { insideWorktree } from '../sandbox/workspace.ts';

/** Planned mistakes: decide which may be planted, then plant them one at a time and see which tests catch them. */

export type Mistake = MistakePlan['mistakes'][number];
export type MistakeOutcome = 'only-new-tests' | 'also-old-tests' | 'caught' | 'missed' | 'timed-out';
export interface MistakeResult { mistake: Mistake; outcome: MistakeOutcome }
type Run = () => Promise<Pick<ExecResult, 'code' | 'timedOut'>>;

const MAX_CHARS = 2000;
const NOT_PLAIN = 'not a plain path in the repository';

const isPlainPath = (file: string) => !file.startsWith('/') && file.split('/').every((p) => p !== '' && p !== '.' && p !== '..');

const occurrences = (text: string, part: string) => text.split(part).length - 1;

/** Names of the findings in `text`, scanned as the added lines of a patch for `file`. */
function riskNames(file: string, text: string): Set<string> {
  // A leading space keeps a line that starts with `++` from looking like a `+++` file header.
  const patch = [`+++ b/${file}`, '@@ -0,0 +1 @@', ...text.split('\n').map((l) => `+ ${l}`)].join('\n');
  return new Set([
    ...secretScan(patch).map((f) => f.message),
    ...riskyCodeScan(patch).map((f) => f.message),
    ...surfaceDelta(patch).map((c) => `new ${c.kind}`),
  ]);
}

function fileRefusal(dir: string, m: Mistake): string | undefined {
  let full: string;
  try {
    full = insideWorktree(dir, m.file);
  } catch {
    return NOT_PLAIN;
  }
  if (!statSync(full, { throwIfNoEntry: false })?.isFile()) return 'no such file';
  const count = occurrences(readFileSync(full, 'utf8'), m.original);
  return count === 1 ? undefined : `the original text occurs ${count} times`;
}

export function refusal(dir: string, m: Mistake, paths: { source: string[]; tests: string[] }): string | undefined {
  if (!isPlainPath(m.file)) return NOT_PLAIN;
  if (!matchAny(m.file, paths.source) || matchAny(m.file, paths.tests)) return "not one of the slice's source files";
  if (m.original.length + m.replacement.length > MAX_CHARS) return `more than ${MAX_CHARS} characters`;
  if (m.original === m.replacement) return 'changes nothing';
  const reason = fileRefusal(dir, m);
  if (reason) return reason;
  const before = riskNames(m.file, m.original);
  const added = [...riskNames(m.file, m.replacement)].find((n) => !before.has(n));
  return added === undefined ? undefined : `adds risky code: ${added}`;
}

export async function tryMistakes(dir: string, mistakes: Mistake[], run: { withNew: Run; withoutNew: Run }, maxOldRuns: number): Promise<MistakeResult[]> {
  const results: MistakeResult[] = [];
  let oldRuns = 0;
  let onlyNewSeen = false;
  for (const mistake of mistakes) {
    const original = readFileSync(insideWorktree(dir, mistake.file));
    const text = original.toString('utf8');
    const at = text.indexOf(mistake.original);
    const planted = text.slice(0, at) + mistake.replacement + text.slice(at + mistake.original.length);
    let outcome: MistakeOutcome;
    try {
      writeFileSync(insideWorktree(dir, mistake.file), planted);
      const fresh = await run.withNew();
      if (fresh.timedOut) outcome = 'timed-out';
      else if (fresh.code === 0) outcome = 'missed';
      else if (oldRuns >= maxOldRuns || onlyNewSeen) outcome = 'caught';
      else {
        oldRuns++;
        const old = await run.withoutNew();
        outcome = old.timedOut ? 'timed-out' : old.code === 0 ? 'only-new-tests' : 'also-old-tests';
      }
    } finally {
      writeFileSync(insideWorktree(dir, mistake.file), original);
    }
    if (outcome === 'only-new-tests') onlyNewSeen = true;
    results.push({ mistake, outcome });
  }
  return results;
}
