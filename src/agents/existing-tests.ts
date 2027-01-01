import type { GateResult } from '../safety/gates.ts';
import { matchAny } from '../safety/tripwires.ts';

const FORBIDS_CHANGE = /\b(?:do not|don['’]t|must not|may not|never|without)\b[^,]*\b(?:chang|modif|edit|alter|touch|remov|rewrit)\w*\b[^,]*\bexisting tests?\b/i;
const STAY_UNCHANGED = /\bexisting tests?\b.*\b(?:unchanged|untouched|unmodified|as they are|without (?:being )?chang\w*|not (?:be )?(?:chang|modif|edit)\w*)\b/i;
/** A rule with an exception needs judgement, so the factory leaves it to the agents. */
const EXCEPTION = /\b(?:other|except|apart from|besides|unless)\b/i;

/** Whether the spec's constraints say that existing tests stay as they are. */
export function keepsExistingTests(constraints: string[]): boolean {
  return constraints
    .flatMap((c) => c.split(/[.;](?:\s|$)|\n/))
    .some((s) => (FORBIDS_CHANGE.test(s) || STAY_UNCHANGED.test(s)) && !EXCEPTION.test(s));
}

/** What the test engineer is told when `keepsExistingTests` is true. */
export const KEEP_EXISTING_TESTS = 'The constraints say that existing tests stay as they are, and the factory checks it. This applies to you too, and it wins over the acceptance criteria. Add new tests, but never change or remove a line of a test that was there before this work. If such a test contradicts a criterion, leave it and say so in `notes`.';

const IMPORT_OR_BLANK = /^\s*(?:$|(?:import|use|from)\b|\} from\b)/;

/** Fails when `patch`, a git diff from before the work, removes or changes a line of an existing test file. Import lines don't count. */
export function existingTestsGate(patch: string, testGlobs: string[]): GateResult {
  const changed = new Set<string>();
  let file = '';
  let inHunk = false;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) { file = ''; inHunk = false; }
    else if (line.startsWith('@@')) inHunk = true;
    else if (!inHunk && line.startsWith('--- a/')) file = line.slice(6).replace(/\t$/, '');
    else if (inHunk && line.startsWith('-') && matchAny(file, testGlobs) && !IMPORT_OR_BLANK.test(line.slice(1))) changed.add(file);
  }
  if (!changed.size) return { gate: 'tests-unmodified', passed: true, detail: 'existing tests unchanged' };
  return { gate: 'tests-unmodified', passed: false, detail: `the constraints keep existing tests as they are, but these were changed: ${[...changed].join(', ')}` };
}
