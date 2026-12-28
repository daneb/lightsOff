export interface Mutants { caught: number; total: number }

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function toRanges(lines: number[]): [number, number][] {
  const ranges: [number, number][] = [];
  for (const n of lines) {
    const last = ranges[ranges.length - 1];
    if (last && last[1] + 1 === n) last[1] = n;
    else ranges.push([n, n]);
  }
  return ranges;
}

/** Added or changed lines per file, as inclusive ranges in new-file numbering. */
export function changedLines(diff: string): Record<string, [number, number][]> {
  const added = new Map<string, number[]>();
  let file: string | null = null;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;

  for (const line of diff.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith('\\')) continue;
      if (line.startsWith('+')) {
        if (file) added.get(file)?.push(newLine) ?? added.set(file, [newLine]);
        newLine++;
        newLeft--;
      } else if (line.startsWith('-')) {
        oldLeft--;
      } else {
        newLine++;
        newLeft--;
        oldLeft--;
      }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const path = line.slice(4).replace(/\t$/, ''); // git ends a name that has a space in it with a tab
      file = path.startsWith('b/') ? path.slice(2) : null;
      continue;
    }
    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
      newLine = Number(hunk[2]);
      newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
    }
  }

  return Object.fromEntries([...added].map(([path, lines]) => [path, toRanges(lines)]));
}

const STRYKER_CAUGHT = new Set(['Killed', 'Timeout']);
const STRYKER_MISSED = new Set(['Survived', 'NoCoverage']);

/** Mutant counts from a Stryker JSON report, over all files. */
export function strykerMutants(report: string): Mutants {
  const parsed = JSON.parse(report) as { files?: Record<string, { mutants?: { status: string }[] }> };
  const counts: Mutants = { caught: 0, total: 0 };
  for (const { mutants = [] } of Object.values(parsed.files ?? {})) {
    for (const { status } of mutants) {
      if (STRYKER_CAUGHT.has(status)) counts.caught++;
      if (STRYKER_CAUGHT.has(status) || STRYKER_MISSED.has(status)) counts.total++;
    }
  }
  return counts;
}

interface CosmicRayResult { worker_outcome?: string; test_outcome?: string | null }

/** Mutant counts from the output of `cosmic-ray dump`. */
export function cosmicRayMutants(dump: string): Mutants {
  const counts: Mutants = { caught: 0, total: 0 };
  for (const line of dump.split('\n')) {
    if (line.trim() === '') continue;
    const [, result] = JSON.parse(line) as [unknown, CosmicRayResult | null];
    if (result?.worker_outcome !== 'normal') continue;
    if (result.test_outcome === 'killed') {
      counts.caught++;
      counts.total++;
    } else if (result.test_outcome === 'survived') {
      counts.total++;
    }
  }
  return counts;
}
