import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseToml, type TomlTable, type TomlValue } from '../src/deps/toml.ts';

const T = { timeout: 10_000 };
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));
const fails = (line: number) => ({ name: 'Error', message: new RegExp(`^line ${line}: `) });

const valid: [string, string, unknown][] = [
  ['AC1 empty text', '', {}],
  ['AC1 scalars', 'a = 1_000\nb = true\nc = false\nd = 1979-05-27T07:32:00Z\ne = 3.14', { a: '1_000', b: true, c: false, d: '1979-05-27T07:32:00Z', e: '3.14' }],
  ['AC2 quoted part in dotted key', 'a."b c".d = true', { a: { 'b c': { d: true } } }],
  ['AC2 spaces around dots', 'a . b = true', { a: { b: true } }],
  ['AC2 literal quoted key with dot', "'x.y' = true", { 'x.y': true }],
  ['AC2 basic quoted key', '"p q" = true', { 'p q': true }],
  ['AC2 bare key with digits and dashes', '1-a_b = true', { '1-a_b': true }],
  ['AC3 table header', '[a.b]\nx = true', { a: { b: { x: true } } }],
  ['AC3 array of tables in order', '[[a.b]]\nx = "1"\n[[a.b]]\nx = "2"', { a: { b: [{ x: '1' }, { x: '2' }] } }],
  ['AC3 subtable of last array item', '[[a]]\nx = true\n[[a]]\ny = true\n[a.b]\nz = true', { a: [{ x: true }, { y: true, b: { z: true } }] }],
  ['AC3 header with quoted key and spaces', '[ a . "b c" ]\nx = true', { a: { 'b c': { x: true } } }],
  ['AC4 literal string keeps backslashes', String.raw`a = 'C:\\x'`, { a: String.raw`C:\\x` }],
  ['AC4 tab escape', String.raw`a = "a\tb"`, { a: 'a\tb' }],
  ['AC4 hex escape', String.raw`a = "\x41"`, { a: 'A' }],
  ['AC4 short unicode escape', String.raw`a = "\u00e9"`, { a: 'é' }],
  ['AC4 long unicode escape', String.raw`a = "\U0001F600"`, { a: '😀' }],
  ['AC4 other escapes', String.raw`a = "\b\f\r\n\e\"\\"`, { a: '\b\f\r\n\u001b"\\' }],
  ['AC5 basic multi-line drops first line break', 'a = """\nx\ny"""', { a: 'x\ny' }],
  ['AC5 literal multi-line drops first line break', "a = '''\nx\\n\ny'''", { a: 'x\\n\ny' }],
  ['AC5 escapes in multi-line basic', 'a = """\\tq\\u00e9"""', { a: '\tqé' }],
  ['AC5 line-ending backslash', 'a = """x \\\n   \n  y"""', { a: 'x y' }],
  ['AC5 quotes before closing basic', 'a = """x"""""', { a: 'x""' }],
  ['AC5 quotes before closing literal', "a = '''x'''''", { a: "x''" }],
  ['AC6 multi-line list with comments and trailing comma', 'deps = [\n  "a", # c\n  "b",\n]', { deps: ['a', 'b'] }],
  ['AC6 nested lists', 'a = [[1, 2], ["x", true]]', { a: [['1', '2'], ['x', true]] }],
  ['AC6 empty list and table', 'a = []\nb = {}', { a: [], b: {} }],
  ['AC6 inline table', 'source = { registry = "https://pypi.org/simple" }', { source: { registry: 'https://pypi.org/simple' } }],
  ['AC6 multi-line inline table', 't = {\n  x = 1, # c\n  y = { z = true },\n}', { t: { x: '1', y: { z: true } } }],
  ['AC7 comments, blank lines, CRLF and BOM', '\uFEFF# top\r\n\r\na = "x" # c\r\n\r\n[t] # h\r\nb = true\r\n', { a: 'x', t: { b: true } }],
];
for (const [name, text, expected] of valid) {
  test(`parses: ${name}`, T, () => {
    assert.deepEqual(plain(parseToml(text)), expected);
  });
}

const invalid: [string, string, number][] = [
  ['unclosed basic string', 'a = "x', 1],
  ['unclosed literal string', "a = 1\nb = 'x", 2],
  ['unclosed multi-line string', 'a = """x', 1],
  ['unknown escape', String.raw`a = "\q"`, 1],
  ['unknown value', 'a = nope', 1],
  ['missing value', 'a =', 1],
  ['missing key', '= 1', 1],
  ['text after value', 'a = 1 b', 1],
  ['text after table name', '[a] b', 1],
  ['unclosed list', 'a = [1, 2', 1],
  ['key set twice', 'a = 1\na = 2', 2],
  ['table given twice', '[a]\nx = 1\n[a]', 3],
  ['CRLF line numbers', 'x = 1\r\ny = 2\r\nz = nope', 3],
  ['after multi-line string', 'a = """\nx\ny"""\nb = nope', 4],
  ['after multi-line list', 'a = [\n  1,\n  2,\n]\nb = nope', 5],
  ['list nested 51 deep', `a = ${'['.repeat(51)}${']'.repeat(51)}`, 1],
  ['inline table nested 51 deep', `a = ${'{ b = '.repeat(51)}1${' }'.repeat(51)}`, 1],
  ['dotted key with 51 parts', `${Array(51).fill('k').join('.')} = 1`, 1],
  ['AC11 100,000 open brackets', `a = ${'['.repeat(100_000)}`, 1],
];
for (const [name, text, line] of invalid) {
  test(`AC8/AC10/AC11 rejects: ${name} (line ${line})`, T, () => {
    assert.throws(() => parseToml(text), fails(line));
  });
}

test('AC10 nesting and dotted keys of exactly 50 parse', T, () => {
  const list = parseToml(`a = ${'['.repeat(50)}${']'.repeat(50)}`);
  const inline = parseToml(`a = ${'{ b = '.repeat(49)}{}${' }'.repeat(49)}`);
  const dotted = parseToml(`${Array(50).fill('k').join('.')} = 1`);
  assert.equal(JSON.stringify(list), `{"a":${'['.repeat(50)}${']'.repeat(50)}}`);
  assert.equal(JSON.stringify(inline), `{"a":${'{"b":'.repeat(49)}{}${'}'.repeat(49)}}`);
  assert.equal(JSON.stringify(dotted), `${'{"k":'.repeat(50)}"1"${'}'.repeat(50)}`);
});

test('AC9 __proto__ is an own key and Object.prototype is untouched', T, () => {
  const r = parseToml('__proto__ = "x"\n[a.__proto__]\npolluted = true');
  assert.equal(Object.hasOwn(r, '__proto__'), true);
  assert.equal(Object.getOwnPropertyDescriptor(r, '__proto__')?.value, 'x');
  assert.equal(Object.getPrototypeOf(r), null);
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
});

test('AC9 constructor and toString are plain keys in dotted keys and headers', T, () => {
  const r = parseToml('constructor.toString = "y"\n[toString]\n__proto__.z = true');
  assert.equal(JSON.stringify(r), '{"constructor":{"toString":"y"},"toString":{"__proto__":{"z":true}}}');
});

test('AC9 every table, nested and inline, has no prototype', T, () => {
  const r = parseToml('t = { u = { v = [{ w = 1 }] } }\n[x.y]\n[[z]]');
  const t = r['t'] as TomlTable;
  const u = t['u'] as TomlTable;
  const w = (u['v'] as TomlValue[])[0] as TomlTable;
  const y = (r['x'] as TomlTable)['y'] as TomlTable;
  const z = (r['z'] as TomlTable[])[0];
  assert.deepEqual([r, t, u, w, r['x'], y, z].map((o) => Object.getPrototypeOf(o)), [null, null, null, null, null, null, null]);
  assert.deepEqual([r['toString'], r['constructor'], y['toString'], w['constructor']], [undefined, undefined, undefined, undefined]);
});

test('AC12 a 2 MB text with 100,000 small tables parses in under 5 seconds', { timeout: 20_000 }, () => {
  const text = Array.from({ length: 100_000 }, (_, i) => `[t${i}]\nname = "package-number-${i}"\n`).join('');
  const start = performance.now();
  const r = parseToml(text);
  const elapsed = performance.now() - start;
  assert.ok(text.length > 1_900_000);
  assert.equal(Object.keys(r).length, 100_000);
  assert.deepEqual(plain(r['t99999']), { name: 'package-number-99999' });
  assert.ok(elapsed < 5000, `took ${elapsed} ms`);
});

test('AC13 Cargo.lock-style sample', T, () => {
  const text = '# generated\nversion = 3\n\n[[package]]\nname = "anyhow"\nversion = "1.0.86"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "b3d1d0"\n\n[[package]]\nname = "app"\nversion = "0.1.0"\ndependencies = [\n "anyhow",\n "serde 1.0.0",\n]\n';
  assert.deepEqual(plain(parseToml(text)), {
    version: '3',
    package: [
      { name: 'anyhow', version: '1.0.86', source: 'registry+https://github.com/rust-lang/crates.io-index', checksum: 'b3d1d0' },
      { name: 'app', version: '0.1.0', dependencies: ['anyhow', 'serde 1.0.0'] },
    ],
  });
});

test('AC13 uv.lock-style sample', T, () => {
  const text = 'version = 1\nrequires-python = ">=3.12"\n\n[[package]]\nname = "idna"\nversion = "3.7"\nsource = { registry = "https://pypi.org/simple" }\nwheels = [\n    { url = "https://x/idna.whl", hash = "sha256:ab" },\n]\n';
  assert.deepEqual(plain(parseToml(text)), {
    version: '1',
    'requires-python': '>=3.12',
    package: [{ name: 'idna', version: '3.7', source: { registry: 'https://pypi.org/simple' }, wheels: [{ url: 'https://x/idna.whl', hash: 'sha256:ab' }] }],
  });
});
