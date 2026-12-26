import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedDependencies, type DependencyChange } from '../src/deps/changes.ts';

const T = { timeout: 10_000 };

const PKG_AB = JSON.stringify({ dependencies: { a: '^1' }, devDependencies: { b: '2.0.0' } });

test('AC1: direct dependencies from package.json are listed with empty version', T, () => {
  const result = changedDependencies({}, { 'package.json': PKG_AB });
  assert.deepEqual(result, [
    { name: 'a', version: '', direct: true },
    { name: 'b', version: '', direct: true },
  ]);
});

test('AC1: an unchanged input lists nothing', T, () => {
  const m = { 'package.json': PKG_AB };
  assert.deepEqual(changedDependencies(m, { ...m }), []);
});

test('AC2: skips local protocols, resolves npm aliases and keeps git/owner-repo sources', T, () => {
  const pkg = JSON.stringify({
    dependencies: {
      w: 'workspace:*',
      f: 'file:../f',
      x: 'npm:@s/real@1',
      g: 'github:o/r',
      h: 'o/r#main',
    },
  });
  assert.deepEqual(changedDependencies({}, { 'package.json': pkg }), [
    { name: '@s/real', version: '', direct: true },
    { name: 'g', version: '', direct: true, resolved: 'github:o/r' },
    { name: 'h', version: '', direct: true, resolved: 'o/r#main' },
  ]);
});

test('AC3: package-lock.json nested entries, non-default resolved, links skipped, lockfile wins', T, () => {
  const lock = JSON.stringify({
    name: 'root',
    lockfileVersion: 3,
    packages: {
      '': { name: 'root', dependencies: { a: '^1' } },
      'node_modules/a': {
        version: '1.2.0',
        resolved: 'https://registry.npmjs.org/a/-/a-1.2.0.tgz',
      },
      'node_modules/a/node_modules/@s/b': {
        version: '2.0.0',
        resolved: 'https://other.example/b.tgz',
      },
      'node_modules/w': { resolved: '../w', link: true },
    },
  });
  const after = {
    'package.json': JSON.stringify({ dependencies: { a: '^1' } }),
    'package-lock.json': lock,
  };
  const result = changedDependencies({}, after);
  assert.deepEqual(result, [
    { name: '@s/b', version: '2.0.0', direct: false, resolved: 'https://other.example/b.tgz' },
    { name: 'a', version: '1.2.0', direct: true },
  ]);
  assert.equal(Object.hasOwn(result[1] ?? {}, 'resolved'), false);
});

const PNPM_LOCK = [
  "lockfileVersion: '9.0'",
  '',
  'importers:',
  '',
  '  .:',
  '    dependencies:',
  '      d:',
  '        specifier: ^1.0.0',
  '        version: 1.0.0',
  '',
  'packages:',
  '',
  "  '@s/c@3.0.0':",
  '    resolution: {integrity: sha512-c}',
  '',
  '  d@1.0.0:',
  '    resolution: {integrity: sha512-d}',
  '',
  '  e@2.0.0:',
  '    resolution: {integrity: sha512-x, tarball: https://other.example/e.tgz}',
  '',
  'snapshots:',
  '',
  '  z@9.9.9: {}',
  '',
].join('\n');

test('AC4: pnpm-lock.yaml reads only the packages: section and tarball resolution', T, () => {
  const result = changedDependencies({}, { 'pnpm-lock.yaml': PNPM_LOCK });
  assert.deepEqual(
    result.map((r: DependencyChange) => [r.name, r.version]),
    [
      ['@s/c', '3.0.0'],
      ['d', '1.0.0'],
      ['e', '2.0.0'],
    ],
  );
  assert.equal(Object.hasOwn(result[0] ?? {}, 'resolved'), false);
  assert.equal(Object.hasOwn(result[1] ?? {}, 'resolved'), false);
  assert.equal(result[2]?.resolved, 'https://other.example/e.tgz');
  assert.equal(result.some((r: DependencyChange) => r.name === 'z'), false);
});

test('AC5: a version bump in a lockfile is reported and unchanged entries are not', T, () => {
  const before = { 'pnpm-lock.yaml': PNPM_LOCK };
  const after = { 'pnpm-lock.yaml': PNPM_LOCK.replace('  d@1.0.0:', '  d@1.1.0:') };
  const result = changedDependencies(before, after);
  assert.deepEqual(
    result.map((r: DependencyChange) => [r.name, r.version]),
    [['d', '1.1.0']],
  );
});

test('AC6: invalid JSON in package.json throws naming the path', T, () => {
  assert.throws(() => changedDependencies({}, { 'pkg/package.json': '{not json' }), (e: unknown) =>
    e instanceof Error && e.message.includes('pkg/package.json'),
  );
});

test('AC6: invalid JSON in package-lock.json throws naming the path', T, () => {
  assert.throws(
    () => changedDependencies({}, { 'pkg/package-lock.json': '{not json' }),
    (e: unknown) => e instanceof Error && e.message.includes('pkg/package-lock.json'),
  );
});

test('AC6: non-object JSON in package.json throws naming the path', T, () => {
  const p = 'pkg/package.json';
  const named = (e: unknown) => e instanceof Error && e.message.includes(p);
  assert.throws(() => changedDependencies({}, { [p]: '[]' }), named);
  assert.throws(() => changedDependencies({}, { [p]: '"x"' }), named);
  assert.throws(() => changedDependencies({}, { [p]: 'null' }), named);
});

test('AC6: non-object JSON in package-lock.json throws naming the path', T, () => {
  const p = 'pkg/package-lock.json';
  const named = (e: unknown) => e instanceof Error && e.message.includes(p);
  assert.throws(() => changedDependencies({}, { [p]: '[]' }), named);
  assert.throws(() => changedDependencies({}, { [p]: '"x"' }), named);
  assert.throws(() => changedDependencies({}, { [p]: 'null' }), named);
});

test('AC7: other base names are ignored and package.json is read in any folder', T, () => {
  const after = {
    'README.md': '# hello {not json',
    'yarn.lock': 'not: [valid',
    'packages/x/package.json': JSON.stringify({ dependencies: { q: '^1' } }),
  };
  assert.deepEqual(changedDependencies({}, after), [{ name: 'q', version: '', direct: true }]);
});
