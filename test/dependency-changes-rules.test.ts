import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedDependencies } from '../src/deps/changes.ts';

const T = { timeout: 10_000 };
const pkg = (json: unknown) => ({ 'package.json': JSON.stringify(json) });
const deps = (dependencies: Record<string, string>) => pkg({ dependencies });
const npm = (packages: Record<string, unknown>) => ({ 'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages }) });
const pnpm = (...lines: string[]) => ({ 'pnpm-lock.yaml': [...lines, ''].join('\n') });

test('package.json: every dependency section is read, and a name in two of them is listed once', T, () => {
  const all = pkg({ dependencies: { a: '1' }, devDependencies: { b: '1' }, optionalDependencies: { c: '1' }, peerDependencies: { a: '>=1', d: '1' } });
  assert.deepEqual(changedDependencies({}, all).map((d) => d.name), ['a', 'b', 'c', 'd']);
});

test('package.json: local protocols are skipped, and any other source is kept as written', T, () => {
  assert.deepEqual(changedDependencies({}, deps({ a: 'file:../a', b: 'link:../b', c: 'workspace:^', d: 'portal:../d', e: 'catalog:' })), []);
  const sources = ['git+ssh://git@example.com/r.git', 'git@example.com:o/r.git', 'git://example.com/r.git', 'github:o/r', 'gitlab:o/r', 'bitbucket:o/r', 'http://example.com/r.tgz', 'https://example.com/r.tgz', 'o/r', 'o/r#v1'];
  for (const resolved of sources) assert.deepEqual(changedDependencies({}, deps({ p: resolved })), [{ name: 'p', version: '', direct: true, resolved }]);
  for (const range of ['*', 'latest', '^1.2.3', '>=1 <3', '1.x || 2.x', '1.0.0-beta.1', '']) assert.deepEqual(changedDependencies({}, deps({ p: range })), [{ name: 'p', version: '', direct: true }], range);
});

test('the same name and version from another source is a change', T, () => {
  const at = (host: string) => npm({ 'node_modules/a': { version: '1.0.0', resolved: `https://${host}/a/-/a-1.0.0.tgz` } });
  assert.deepEqual(changedDependencies(at('registry.npmjs.org'), at('other.example')), [{ name: 'a', version: '1.0.0', direct: false, resolved: 'https://other.example/a/-/a-1.0.0.tgz' }]);
  // Not the npm registry, only a name that starts like it.
  assert.equal(changedDependencies({}, at('registry.npmjs.org.other.example')).length, 1);
  assert.ok(changedDependencies({}, at('registry.npmjs.org.other.example'))[0].resolved);
});

test('package-lock.json: aliases use their real name, local and versionless entries are skipped, repeats are listed once', T, () => {
  const lock = npm({
    '': { version: '1.0.0' },
    'packages/w': { name: 'w', version: '1.0.0' },
    'node_modules/w': { version: '1.0.0', resolved: 'packages/w', link: true },
    'node_modules/f': { version: '1.0.0', resolved: 'file:vendor/f' },
    'node_modules/v': {},
    'node_modules/alias': { name: 'real', version: '2.0.0' },
    'node_modules/a': { version: '1.0.0' },
    'node_modules/b/node_modules/a': { version: '1.0.0' },
  });
  assert.deepEqual(changedDependencies({}, lock), [{ name: 'a', version: '1.0.0', direct: false }, { name: 'real', version: '2.0.0', direct: false }]);
});

test('pnpm-lock.yaml: only the packages section counts, and an entry can come from a URL', T, () => {
  const lock = pnpm("lockfileVersion: '9.0'", '', 'packages:', '', '  a@1.0.0:', '    resolution: {integrity: sha512-a, tarball: https://registry.npmjs.org/a/-/a-1.0.0.tgz}', '',
    '  u@https://other.example/u.tgz:', '    resolution: {tarball: https://other.example/u.tgz}', '    version: 3.0.0', '', 'snapshots:', '', '  z@9.9.9:', '    dependencies:', '      a: 1.0.0');
  assert.deepEqual(changedDependencies({}, lock), [{ name: 'a', version: '1.0.0', direct: false }, { name: 'u', version: '', direct: false, resolved: 'https://other.example/u.tgz' }]);
});

test('direct follows the manifests: a locked package that a package.json names is direct', T, () => {
  const after = { ...deps({ a: '^1' }), ...pnpm('packages:', '', '  a@1.0.0:', '    resolution: {integrity: sha512-a}', '', '  b@1.0.0:', '    resolution: {integrity: sha512-b}') };
  assert.deepEqual(changedDependencies({}, after), [{ name: 'a', version: '1.0.0', direct: true }, { name: 'b', version: '1.0.0', direct: false }]);
});

test('pnpm-lock.yaml: local packages are skipped, and a git source is kept as written', T, () => {
  const lock = pnpm('packages:', '', '  h@file:vendor/h:', '    resolution: {directory: vendor/h, type: directory}', '', '  t@file:vendor/t.tgz:', '    resolution: {integrity: sha512-t, tarball: file:vendor/t.tgz}', '',
    '  g@git+ssh://git@example.com/r.git#abc:', '    resolution: {commit: abc, repo: git+ssh://git@example.com/r.git, type: git}');
  assert.deepEqual(changedDependencies({}, lock), [{ name: 'g', version: '', direct: false, resolved: 'git+ssh://git@example.com/r.git#abc' }]);
});

test('a manifest that points a locked package at another source is a change, even with the lockfile untouched', T, () => {
  const lock = npm({ 'node_modules/a': { version: '1.0.0', resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz' } });
  assert.deepEqual(changedDependencies({ ...deps({ a: '^1' }), ...lock }, { ...deps({ a: 'git+https://other.example/a.git' }), ...lock }), [
    { name: 'a', version: '', direct: true, resolved: 'git+https://other.example/a.git' },
  ]);
});
