import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { scopeRubric } from '../src/agents/supervisor.ts';

const ROOT = join(import.meta.dirname, '..');
const read = (f: string) => readFileSync(join(ROOT, f), 'utf8');

test('README: the quick-start request is ready to dispatch as written', () => {
  const block = /```text\n([\s\S]*?)```/.exec(read('README.md'));
  assert.ok(block, 'the quick start has a request to paste');
  const request = block[1].replace(/^ {3}/gm, '').trim();
  assert.match(request, /slugify/, 'the mock driver can only build slugify');
  const r = scopeRubric(request, { id: 'demo', name: 'demo', location: '/demo' });
  assert.deepEqual([r.ready, r.questions], [true, []], JSON.stringify(r));
});

test('README, CONTRIBUTING and SECURITY: local links and images exist', () => {
  for (const file of ['README.md', 'CONTRIBUTING.md', 'docs/SECURITY.md']) {
    const links = [...read(file).matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)|src="([^"]+)"/g)].map((m) => m[1] ?? m[2]).filter((l) => !/^https?:/.test(l));
    for (const l of links) assert.ok(existsSync(join(ROOT, dirname(file), l)), `${file} links to ${l}`);
  }
});
