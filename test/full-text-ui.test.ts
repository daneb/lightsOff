import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fullTextHash, loadFullText, readable } from '../web/src/full-text.ts';

const T = { timeout: 10_000 };
const HASH = 'a'.repeat(64);

test('AC1: fullTextHash finds the stored text of a tool call or a long text', T, () => {
  assert.equal(fullTextHash({ attributes: { 'tool.input_hash': HASH } }), HASH);
  assert.equal(fullTextHash({ attributes: { text_hash: HASH } }), HASH);
  assert.equal(fullTextHash({ attributes: { text: 'short' } }), undefined);
  assert.equal(fullTextHash({ reason: 'not telemetry' }), undefined);
  assert.equal(fullTextHash(undefined), undefined);
});

test('AC1: readable shows a tool input field by field, with real line breaks', T, () => {
  assert.equal(readable('{"command":"cat <<X\\na\\nX","timeout":5,"description":"Write it"}'), 'command:\ncat <<X\na\nX\ntimeout: 5\ndescription: Write it');
  for (const other of ['plain text', 'null', '[1,2]', '42']) assert.equal(readable(other), other);
});

test('AC1: loadFullText asks for the blob, and gives the error when it cannot be read', T, async () => {
  const paths: string[] = [];
  const get = async (path: string) => { paths.push(path); return { content: '{"command":"ls"}' }; };
  assert.deepEqual(await loadFullText(get, HASH), { ok: true, text: 'command: ls' });
  assert.deepEqual(paths, [`/api/blobs/${HASH}`]);
  const broken = async () => { throw new Error('no such blob'); };
  assert.deepEqual(await loadFullText(broken, HASH), { ok: false, error: 'no such blob' });
});

test('AC2: the run page and the ledger page offer the full text, and the ledger summary names the tool input', T, () => {
  const view = (name: string) => readFileSync(new URL(`../web/src/views/${name}.tsx`, import.meta.url), 'utf8');
  assert.match(view('Run'), /a\.hash && .*<FullText hash=\{a\.hash\}/);
  // The list drops its oldest line during a run, so an opened text must belong to its line, not to a position.
  assert.match(view('Run'), /<div key=\{`\$\{a\.ts\} \$\{a\.hash \?\? i\}`\}/);
  assert.match(view('Ledger'), /fullTextHash\(sel\.payload\) && .*<FullText key=\{sel\.seq\} hash=\{fullTextHash\(sel\.payload\)!\}/);
  assert.match(view('Command'), /case 'agent\.telemetry': .*p\.attributes\['tool\.input'\]/);
});
