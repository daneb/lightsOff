import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const roadmap = (): string => readFileSync(new URL('../docs/ROADMAP.md', import.meta.url), 'utf8');

/** Split markdown into list entries: a numbered or bulleted line plus its indented continuation lines. */
function entries(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    if (/^\s*(?:\d+\.|[*-])\s/.test(line)) out.push(line);
    else if (/^\s+\S/.test(line) && out.length > 0) out[out.length - 1] += `\n${line}`;
    else out.push('');
  }
  return out.filter((e) => e !== '');
}

interface Item { name: string; find: RegExp; refs: RegExp[] }

const ITEMS: Record<string, Item> = {
  lTrack: { name: 'L-track design approval', find: /L-track design-approval/i, refs: [/#22\b/, /#23\b/, /#24\b/] },
  cost: { name: 'cost and time per run', find: /cost and time per run/i, refs: [/#10\b/] },
  resume: { name: 'Resume', find: /\*\*Resume\b/, refs: [/item 4|#13\b[\s\S]*#19\b/i] },
  cancel: { name: 'cancel a run', find: /cancel/i, refs: [/#20\b/, /#21\b/] },
};

/** Assert the named entry exists, is struck through, marked done, not in progress, and cites its PRs. */
function assertDone(text: string, item: Item): void {
  const entry = entries(text).find((e) => item.find.test(e));
  assert.ok(entry, `roadmap entry "${item.name}" not found`);
  assert.match(entry, /~~[^~]+~~/, `roadmap entry "${item.name}" is not struck through`);
  assert.match(entry, /\bdone\b/i, `roadmap entry "${item.name}" is not marked done`);
  assert.doesNotMatch(entry, /in progress/i, `roadmap entry "${item.name}" still says in progress`);
  item.refs.forEach((r) => assert.match(entry, r, `roadmap entry "${item.name}" is missing reference ${r}`));
}

test('roadmap marks the L-track design approval entry done with #22, #23, #24', { timeout: 10_000 }, () => {
  assertDone(roadmap(), ITEMS.lTrack);
});

test('roadmap marks the cost and time per run entry done with #10', { timeout: 10_000 }, () => {
  assertDone(roadmap(), ITEMS.cost);
});

test('roadmap marks the Resume harden entry done, pointing at the P1 resume item', { timeout: 10_000 }, () => {
  assertDone(roadmap(), ITEMS.resume);
});

test('roadmap has a cancel-a-run entry marked done with #20, #21', { timeout: 10_000 }, () => {
  assertDone(roadmap(), ITEMS.cancel);
});

test('roadmap check fails and names the entry when L-track reverts to in progress', { timeout: 10_000 }, () => {
  const reverted = '5. ~~**The L-track design-approval step.**~~ **Done** (#22, #23, #24). **In progress**.\n';
  assert.throws(() => assertDone(reverted, ITEMS.lTrack), /L-track design approval/);
});

test('roadmap check fails and names the entry when a cancel PR number is missing', { timeout: 10_000 }, () => {
  const missing = '11. ~~**Cancel a run.**~~ **Done** (#20), built by the factory itself.\n';
  assert.throws(() => assertDone(missing, ITEMS.cancel), /cancel a run/);
});
