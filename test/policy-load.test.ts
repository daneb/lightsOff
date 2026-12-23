import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, symlinkSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadPolicies } from '../src/safety/policy/load.ts';
import { PolicySyntaxError } from '../src/safety/policy/parse.ts';
import { sha256, hashOf } from '../src/core/canonical.ts';

const T = { timeout: 10_000 };
const pol = (id: string) => `@id("${id}") permit (principal, action, resource);\n`;
const BASE = { 'base.cedar': pol('t.base') };

function folder(t: TestContext, files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(join(tmpdir(), 'policy-load-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}
const ids = (dir: string) => loadPolicies(dir).policies.map((p) => p.id);
const throwsNaming = (dir: string, ...names: string[]) =>
  assert.throws(() => loadPolicies(dir), (e) => e instanceof Error && names.every((n) => e.message.includes(n)));

test('selects .cedar files with base.cedar first, then by name; policies follow file order', T, (t) => {
  const files = {
    'b.cedar': pol('b.one') + pol('b.two'),
    'base.cedar': pol('base.one'),
    'a.cedar': pol('a.one') + pol('a.two'),
    'notes.txt': 'not a policy',
  };
  const set = loadPolicies(folder(t, files));
  assert.deepEqual(set.files.map((f) => f.name), ['base.cedar', 'a.cedar', 'b.cedar']);
  assert.deepEqual(set.files.map((f) => f.text), [files['base.cedar'], files['a.cedar'], files['b.cedar']]);
  assert.deepEqual(set.files.map((f) => f.sha256), [files['base.cedar'], files['a.cedar'], files['b.cedar']].map((s) => sha256(Buffer.from(s))));
  assert.deepEqual(set.policies.map((p) => p.id), ['base.one', 'a.one', 'a.two', 'b.one', 'b.two']);
});

test('sorts names with plain < comparison, not locale', T, (t) => {
  const set = loadPolicies(folder(t, { 'a.cedar': pol('t.a'), '_.cedar': pol('t.under'), 'B.cedar': pol('t.upper'), ...BASE }));
  assert.deepEqual(set.files.map((f) => f.name), ['base.cedar', 'B.cedar', '_.cedar', 'a.cedar']);
  assert.deepEqual(set.policies.map((p) => p.id), ['t.base', 't.upper', 't.under', 't.a']);
});

test('set hash is independent of write order and equals hashOf(name, sha256 pairs)', T, (t) => {
  const one = loadPolicies(folder(t, { ...BASE, 'a.cedar': pol('t.a'), 'b.cedar': pol('t.b') }));
  const two = loadPolicies(folder(t, { 'b.cedar': pol('t.b'), 'a.cedar': pol('t.a'), ...BASE }));
  assert.equal(one.hash, two.hash);
  assert.equal(one.hash, hashOf(one.files.map((f) => [f.name, f.sha256])));
});

test('set hash changes with content, file name and membership', T, (t) => {
  const base = loadPolicies(folder(t, { ...BASE, 'a.cedar': pol('t.a') })).hash;
  assert.notEqual(loadPolicies(folder(t, { ...BASE, 'a.cedar': pol('t.b') })).hash, base);
  assert.notEqual(loadPolicies(folder(t, { ...BASE, 'c.cedar': pol('t.a') })).hash, base);
  assert.notEqual(loadPolicies(folder(t, { ...BASE, 'a.cedar': pol('t.a'), 'c.cedar': pol('t.c') })).hash, base);
});

test('throws when the folder does not exist', T, (t) => {
  assert.throws(() => loadPolicies(join(folder(t, {}), 'missing')));
});

test('throws naming base.cedar when it is missing', T, (t) => {
  const dir = folder(t, { 'a.cedar': pol('t.a') });
  throwsNaming(dir, 'base.cedar');
  writeFileSync(join(dir, 'base.cedar'), pol('t.base'));
  assert.deepEqual(ids(dir), ['t.base', 't.a']);
});

test('throws naming a .cedar entry that is a folder', T, (t) => {
  const dir = folder(t, BASE);
  mkdirSync(join(dir, 'sub.cedar'));
  throwsNaming(dir, 'sub.cedar');
  rmSync(join(dir, 'sub.cedar'), { recursive: true });
  assert.deepEqual(ids(dir), ['t.base']);
});

test('throws naming a .cedar entry that is a symbolic link', T, (t) => {
  const dir = folder(t, BASE);
  const target = join(folder(t, { 'real.cedar': pol('t.link') }), 'real.cedar');
  symlinkSync(target, join(dir, 'link.cedar'));
  throwsNaming(dir, 'link.cedar');
  rmSync(join(dir, 'link.cedar'));
  assert.deepEqual(ids(dir), ['t.base']);
});

test('throws naming a file that ends in .cedar only when case is ignored', T, (t) => {
  const dir = folder(t, { ...BASE, 'extra.CEDAR': pol('t.extra') });
  throwsNaming(dir, 'extra.CEDAR');
  rmSync(join(dir, 'extra.CEDAR'));
  assert.deepEqual(ids(dir), ['t.base']);
});

test('throws naming a file that is not valid UTF-8', T, (t) => {
  const dir = folder(t, { ...BASE, 'bad.cedar': Buffer.concat([Buffer.from([0x2f, 0x2f, 0xff, 0x0a]), Buffer.from(pol('t.bad'))]) });
  throwsNaming(dir, 'bad.cedar');
  rmSync(join(dir, 'bad.cedar'));
  assert.deepEqual(ids(dir), ['t.base']);
});

test('throws naming an empty .cedar file', T, (t) => {
  const dir = folder(t, { ...BASE, 'empty.cedar': '' });
  throwsNaming(dir, 'empty.cedar');
  rmSync(join(dir, 'empty.cedar'));
  assert.deepEqual(ids(dir), ['t.base']);
});

test('throws naming a .cedar file holding only comments', T, (t) => {
  const dir = folder(t, { ...BASE, 'comments.cedar': '// nothing here\n' });
  throwsNaming(dir, 'comments.cedar');
  rmSync(join(dir, 'comments.cedar'));
  assert.deepEqual(ids(dir), ['t.base']);
});

test('surfaces the PolicySyntaxError naming the broken file', T, (t) => {
  const dir = folder(t, { ...BASE, 'broken.cedar': '@id("t.broken") permit (principal, action;\n' });
  assert.throws(() => loadPolicies(dir), (e) => e instanceof PolicySyntaxError && e.message.includes('broken.cedar'));
  rmSync(join(dir, 'broken.cedar'));
  assert.deepEqual(ids(dir), ['t.base']);
});

test('throws naming the id and both files when an @id repeats across files', T, (t) => {
  const dir = folder(t, { 'base.cedar': pol('t.same'), 'dup.cedar': pol('t.same') });
  throwsNaming(dir, 't.same', 'base.cedar', 'dup.cedar');
  rmSync(join(dir, 'dup.cedar'));
  assert.deepEqual(ids(dir), ['t.same']);
});

test('loading twice gives deep-equal results and writes nothing', T, (t) => {
  const dir = folder(t, { ...BASE, 'a.cedar': pol('t.a'), 'notes.txt': 'x' });
  const snapshot = () => readdirSync(dir).sort().map((n) => [n, readFileSync(join(dir, n), 'utf8')]);
  const before = snapshot();
  assert.deepEqual(loadPolicies(dir), loadPolicies(dir));
  assert.deepEqual(snapshot(), before);
});

test('default folder is the module folder, not the current directory', T, (t) => {
  const outcome = (f: () => unknown) => { try { return f(); } catch (e) { return (e as Error).message; } };
  const moduleDir = resolve(import.meta.dirname, '../src/safety/policy');
  const cwd = process.cwd();
  process.chdir(folder(t, { 'base.cedar': pol('t.cwd') }));
  try {
    assert.deepEqual(outcome(() => loadPolicies()), outcome(() => loadPolicies(moduleDir)));
  } finally {
    process.chdir(cwd);
  }
});
