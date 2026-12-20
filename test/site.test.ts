import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const html = read('site/index.html');
const refs = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1]);

test('every link to the site itself or to this repo leads somewhere', () => {
  for (const ref of refs) {
    if (ref.startsWith('#')) assert.ok(html.includes(`id="${ref.slice(1)}"`), ref);
    else if (ref.startsWith('images/')) assert.ok(existsSync(join(root, 'docs', ref)), ref);
    else if (!/^(https|data):/.test(ref)) assert.ok(existsSync(join(root, 'site', ref)), ref);
    const doc = /blob\/master\/([^#]+)(?:#(.+))?$/.exec(ref);
    if (!doc) continue;
    assert.ok(existsSync(join(root, doc[1])), ref);
    const anchors = [...read(doc[1]).matchAll(/^#+ (.+)$/gm)].map((m) => m[1].toLowerCase().replace(/[^\w\s-]/g, '').replace(/\s/g, '-'));
    if (doc[2]) assert.ok(anchors.includes(doc[2]), ref);
  }
});

test('the page loads nothing from another site, as it says', () => {
  assert.doesNotMatch(html, /<(?:script|img)[^>]+src="https?:|<link rel="(?:stylesheet|icon|preload)" href="https?:/);
  assert.doesNotMatch(read('site/style.css'), /@import|url\(\s*["']?(?:https?:)?\/\//);
  assert.match(html, /default-src 'none'/);
});

test('the run figures add up and match the README', () => {
  const n = [...html.matchAll(/<li class="r\w+"><b>(\d+)<\/b>/g)].map((m) => Number(m[1]));
  assert.equal(n.reduce((a, b) => a + b, 0), 57);
  assert.match(read('README.md'), /57 real runs on its own repo: 26 completed, 28 failed \(9 on usage limits, 10 over the line budget\) and 3 were cut off/);
  assert.deepEqual(n, [26, 10, 9, 28 - 10 - 9, 3]);
});
