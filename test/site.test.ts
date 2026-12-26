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

test('the run figures add up and match the README and the roadmap', () => {
  const n = [...html.matchAll(/<li class="(\w+)"><b>(\d+)<\/b>/g)].map((m) => [m[1], Number(m[2])] as const);
  assert.deepEqual(n, [['done', 78], ['declined', 2], ['stopped', 8], ['size', 11], ['other', 30], ['restart', 3]]);
  const counted = n.reduce((a, [, runs]) => a + runs, 0);
  assert.equal(counted, 150 - 13 - 1 - 4);
  assert.match(html, /150 real runs.* 18 .*13 hit an AI usage limit, 1 couldn’t use our AI subscription, and 4 were cancelled.*the other 132 /);
  assert.ok(html.includes(`>${Math.round((100 * n[0][1]) / counted)}% of its real runs finish<`));
  const bars = [...read('site/style.css').matchAll(/\.bar \.(\w+) \{ flex: (\d+); \}/g)].map((m) => [m[1], Number(m[2])] as const);
  assert.deepEqual(bars, n, 'each part of the bar is as long as its figure');
  assert.match(html, /77 of 124 requests finished, or 62%/);

  const readme = read('README.md');
  const rows = [...readme.matchAll(/^\| (Completed|Declined|Stopped|Went over|Failed|Cut off)[^|]*\| (\d+) \|$/gm)].map((m) => Number(m[2]));
  assert.deepEqual(rows.sort((a, b) => a - b), n.map(([, runs]) => runs).sort((a, b) => a - b), 'the README table has the same figures');
  assert.match(readme, /150 real runs had ended/);
  assert.match(readme, /\*\*132\*\*[^]*13 hit a usage limit, 1 couldn't use our AI subscription, 4 were cancelled repeats \| 18 \|/);
  assert.match(readme, /That is 59% of counted runs\. Judged by its last run, 77 of 124 work items finished/);
  assert.match(read('docs/ROADMAP.md'), /78 of 132 counted runs completed \(59%\)/);
});

test('the drill tally covers all 22 drills, and each row of dots matches its figure', () => {
  const rows = [...html.matchAll(/<li><b>(\d+)<\/b><span class="dots(?: off)?" data-n="(\d+)">/g)].map((m) => [Number(m[1]), Number(m[2])]);
  for (const [figure, dots] of rows) assert.equal(dots, figure);
  assert.equal(rows.reduce((a, [figure]) => a + figure, 0), 22);
});

test('the site gives the same Ubuntu sandbox commands as the README', () => {
  const commands = [...read('README.md').matchAll(/^ {2}(sudo .+)$/gm)].map((m) => m[1]);
  assert.equal(commands.length, 3);
  assert.ok(html.includes(commands.join('\n')));
});

test('each bar in the port chart is as long as the score beside it', () => {
  const rows = [...html.matchAll(/<rect width="(\d+)".*?<td>(\d+)<\/td>/g)].map((m) => [Number(m[1]), Number(m[2])]);
  assert.equal(rows.length, 10);
  for (const [bar, score] of rows) assert.equal(bar, score);
  assert.equal(rows.at(-1)![1], 517);
});

test('setup is run as a script: on pnpm 10, `pnpm setup` is a built-in command that edits the shell profile', () => {
  for (const p of ['README.md', 'CONTRIBUTING.md', 'site/index.html']) {
    assert.match(read(p), /^pnpm run setup\b/m, p);
    assert.doesNotMatch(read(p), /pnpm setup\b/, p);
  }
});
