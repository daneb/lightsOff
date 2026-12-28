import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { closingLines } from '../src/agents/issues.ts';
import type { IssueLink } from '../src/safety/merge-policy.ts';

const T = { timeout: 10_000 };

test('closingLines takes trimmed, case-insensitive, de-duplicated Closes lines from a written request', T, () => {
  const request = 'Fix it.\n\nCloses #73, #74\r\n  closes #9.\nCloses #74';

  const lines = closingLines(request);

  assert.deepEqual(lines, ['Closes #73', 'Closes #74', 'Closes #9']);
});

test('closingLines ignores lines that are not whole closing lines', T, () => {
  const request = [
    'This closes #5 later.',
    'This closes #5',
    'Closes #5 later.',
    'Closes acme/x#8',
    'Closes #',
    'Closes 12',
  ].join('\n');

  const lines = closingLines(request);

  assert.deepEqual(lines, []);
});

test('closingLines with an issue closes only that issue', T, () => {
  const issue: IssueLink = {
    repo: 'acme/widgets', number: 3, url: 'https://github.com/acme/widgets/issues/3',
    authorAssociation: 'OWNER', injection: [],
  };

  const lines = closingLines('Closes #5', issue);

  assert.deepEqual(lines, ['Closes acme/widgets#3']);
});

test('pipeline builds the PR body closing lines with closingLines', T, () => {
  const src = readFileSync(new URL('../src/agents/pipeline.ts', import.meta.url), 'utf8');

  assert.ok(src.includes('closingLines(ctx.request, ctx.issue, '));
  assert.ok(src.includes("closing.join('\\n')"));
  assert.ok(!src.includes('Closes ${'));
});
