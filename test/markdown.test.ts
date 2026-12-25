import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LedgerEvent } from '../src/core/ledger.ts';
import { inlineCode, codeCell } from '../src/agents/markdown.ts';
import { missingReferenceNote } from '../src/agents/reference.ts';
import { stageFooter } from '../src/agents/provenance.ts';

type Ev = Pick<LedgerEvent, 'seq' | 'type' | 'payload'>;
const ev = (seq: number, type: string, payload: Record<string, unknown>): Ev => ({ seq, type, payload });
const T = { timeout: 10_000 };
const HEAD = '| Stage | Principal | Contract | Ledger |\n|---|---|---|---|\n';
const cells = (row: string) => row.split(/(?<!\\)\|/).slice(1, -1);

test('inlineCode wraps plain text in single backticks', T, () => {
  assert.equal(inlineCode('a'), '`a`');
});

test('inlineCode uses a fence one longer than the longest backtick run', T, () => {
  assert.equal(inlineCode('a`b'), '``a`b``');
  assert.equal(inlineCode('x```y'), '````x```y````');
});

test('inlineCode pads with a space when text starts or ends with a backtick', T, () => {
  assert.equal(inlineCode('`a`'), '`` `a` ``');
});

test('inlineCode turns each whitespace run containing a line break into one space', T, () => {
  assert.equal(inlineCode('a\nb'), '`a b`');
  assert.equal(inlineCode('a  \n  b'), '`a b`');
});

test('inlineCode collapses line breaks before choosing padding', T, () => {
  assert.equal(inlineCode('\n`a`\n'), '``  `a`  ``');
});

test('inlineCode pads text that both starts and ends with a space', T, () => {
  assert.equal(inlineCode(' a '), '`  a  `');
});

test('inlineCode does not pad text of only spaces or with a space on one side', T, () => {
  assert.equal(inlineCode('   '), '`   `');
  assert.equal(inlineCode(' a'), '` a`');
});

test('inlineCode returns an empty string for empty text', T, () => {
  assert.equal(inlineCode(''), '');
});

test('inlineCode never returns a line break', T, () => {
  assert.ok(!/[\r\n]/.test(inlineCode('a\r\n`\nb\n')));
});

test('codeCell escapes pipes on top of inlineCode', T, () => {
  assert.equal(codeCell('a|b'), '`a\\|b`');
  assert.equal(codeCell('`|`'), '`` `\\|` ``');
});

test('codeCell equals inlineCode for text without pipes, and empty for empty', T, () => {
  assert.equal(codeCell('a`b'), inlineCode('a`b'));
  assert.equal(codeCell(''), '');
});

test('missingReferenceNote renders a line with backticks via inlineCode', T, () => {
  const note = missingReferenceNote(['plain line', 'use `foo` here'], 3);
  assert.ok(note.endsWith('Missing:\n- `plain line`\n- ``use `foo` here``'));
});

test('missingReferenceNote is unchanged for lines without backticks', T, () => {
  assert.equal(missingReferenceNote(['a', 'b c'], 4), '\n\n**2 of 4 reference lines from the request are not in this spec.** Later agents see only the spec. Missing:\n- `a`\n- `b c`');
});

test('stageFooter keeps awkward principal, contract and role in one four-cell row', T, () => {
  const events = [
    ev(1, 'stage.started', { stageId: 's', role: 'dev|x`y\nz', sliceId: 's1' }),
    ev(2, 'identity.issued', { stageId: 's', principal: 'Agent::"a`b|c\nd"' }),
    ev(3, 'contract.issued', { stageId: 's', contract: { contractId: 'ct`1' } }),
    ev(4, 'contract.issued', { stageId: 's', contract: { contractId: 'ct|2' } }),
    ev(5, 'stage.completed', { stageId: 's' }),
  ];
  const out = stageFooter(events, 's1');
  const row = '| dev\\|x\\`y z | ``Agent::"a`b\\|c d"`` | ``ct`1``, `ct\\|2` | 1–5 |';
  assert.equal(out, HEAD + row);
  assert.equal(cells(out.split('\n')[2]).length, 4);
});

test('stageFooter shows an en dash for missing role, principal and contract', T, () => {
  const events = [
    ev(1, 'stage.started', { stageId: 's', sliceId: 's1' }),
    ev(2, 'contract.issued', { stageId: 's', contract: {} }),
    ev(3, 'stage.completed', { stageId: 's' }),
  ];
  const out = stageFooter(events, 's1');
  assert.equal(out, `${HEAD}| – | – | – | 1–3 |`);
  assert.ok(!out.includes('undefined'));
});

test('stageFooter shows an en dash for empty or blank role, principal and contract id', T, () => {
  const events = [
    ev(1, 'stage.started', { stageId: 's', role: '  ', sliceId: 's1' }),
    ev(2, 'identity.issued', { stageId: 's', principal: '' }),
    ev(3, 'contract.issued', { stageId: 's', contract: { contractId: ' \n ' } }),
    ev(4, 'stage.completed', { stageId: 's' }),
  ];
  assert.equal(stageFooter(events, 's1'), `${HEAD}| – | – | – | 1–4 |`);
});
