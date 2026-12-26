import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lookup, type FetchJson } from '../src/deps/registry.ts';

const T = { timeout: 10_000 };

const BODY = {
  versions: { '1.0.0': { scripts: { postinstall: 'node x.js' } } },
  time: { created: '2020-01-01T00:00:00.000Z', '1.0.0': '2020-01-02T00:00:00.000Z' },
};

function answer(status: number, body: unknown): FetchJson {
  return async () => ({ status, body });
}

function recorder(status: number, body: unknown): { urls: string[]; fetchJson: FetchJson } {
  const urls: string[] = [];
  const fetchJson: FetchJson = async (url: string) => {
    urls.push(url);
    return { status, body };
  };
  return { urls, fetchJson };
}

test('AC1: an existing version gives its publish times and install scripts', T, async () => {
  const r = await lookup('pkg', '1.0.0', answer(200, BODY));
  assert.equal(r.exists, true);
  assert.equal(r.publishedAt, '2020-01-02T00:00:00.000Z');
  assert.equal(r.createdAt, '2020-01-01T00:00:00.000Z');
  assert.equal(r.installScripts, true);
  assert.equal(r.error, undefined);
});

test('AC1: a version with only a test script has no install scripts', T, async () => {
  const body = { ...BODY, versions: { '1.0.0': { scripts: { test: 'x' } } } };
  const r = await lookup('pkg', '1.0.0', answer(200, body));
  assert.equal(r.exists, true);
  assert.equal(r.installScripts, false);
});

test('AC2: a 404 means the package does not exist, without error', T, async () => {
  const r = await lookup('pkg', '1.0.0', answer(404, null));
  assert.equal(r.exists, false);
  assert.equal(r.error, undefined);
});

test('AC3: a missing version does not exist, without error', T, async () => {
  const r = await lookup('pkg', '2.0.0', answer(200, BODY));
  assert.equal(r.exists, false);
  assert.equal(r.error, undefined);
});

test('AC3: an inherited property name like constructor is not a version', T, async () => {
  const r = await lookup('pkg', 'constructor', answer(200, BODY));
  assert.equal(r.exists, false);
  assert.equal(r.error, undefined);
});

test('AC3: the empty version reports the package and its creation time', T, async () => {
  const r = await lookup('pkg', '', answer(200, BODY));
  assert.equal(r.exists, true);
  assert.equal(r.createdAt, '2020-01-01T00:00:00.000Z');
  assert.equal(r.publishedAt, undefined);
});

test('AC4: a rejecting fetch resolves with an error mentioning the cause', T, async () => {
  const fetchJson: FetchJson = async () => {
    throw new Error('offline');
  };
  const r = await lookup('pkg', '1.0.0', fetchJson);
  assert.equal(r.exists, false);
  assert.equal(typeof r.error, 'string');
  assert.match(r.error ?? '', /offline/);
});

test('AC4: a 500 status resolves with an error mentioning 500', T, async () => {
  const r = await lookup('pkg', '1.0.0', answer(500, null));
  assert.equal(r.exists, false);
  assert.match(r.error ?? '', /500/);
});

test('AC4: a null body resolves with a non-empty error', T, async () => {
  const r = await lookup('pkg', '1.0.0', answer(200, null));
  assert.equal(r.exists, false);
  assert.equal(typeof r.error, 'string');
  assert.ok((r.error ?? '').length > 0);
});

test('AC4: a body without a versions object resolves with a non-empty error', T, async () => {
  const r = await lookup('pkg', '1.0.0', answer(200, { time: BODY.time }));
  assert.equal(r.exists, false);
  assert.equal(typeof r.error, 'string');
  assert.ok((r.error ?? '').length > 0);
});

test('AC5: a path-traversal name is refused without a fetch', T, async () => {
  const { urls, fetchJson } = recorder(200, BODY);
  const r = await lookup('../evil', '1.0.0', fetchJson);
  assert.equal(r.exists, false);
  assert.equal(urls.length, 0);
});

test('AC5: a name with a space is refused without a fetch', T, async () => {
  const { urls, fetchJson } = recorder(200, BODY);
  const r = await lookup('a b', '1.0.0', fetchJson);
  assert.equal(r.exists, false);
  assert.equal(urls.length, 0);
});

test('AC5: a name with a query string is refused without a fetch', T, async () => {
  const { urls, fetchJson } = recorder(200, BODY);
  const r = await lookup('a?x=1', '1.0.0', fetchJson);
  assert.equal(r.exists, false);
  assert.equal(urls.length, 0);
});

test('AC5: an empty name is refused without a fetch', T, async () => {
  const { urls, fetchJson } = recorder(200, BODY);
  const r = await lookup('', '1.0.0', fetchJson);
  assert.equal(r.exists, false);
  assert.equal(urls.length, 0);
});

test('AC6: a plain name is fetched once from the registry URL', T, async () => {
  const { urls, fetchJson } = recorder(404, null);
  await lookup('pkg', '1.0.0', fetchJson);
  assert.deepEqual(urls, ['https://registry.npmjs.org/pkg']);
});

test('AC6: a scoped name is fetched once with its slash encoded', T, async () => {
  const { urls, fetchJson } = recorder(404, null);
  await lookup('@s/pkg', '1.0.0', fetchJson);
  assert.deepEqual(urls, ['https://registry.npmjs.org/@s%2Fpkg']);
});

test('AC7: non-string times are left out', T, async () => {
  const body = { versions: BODY.versions, time: { created: 123, '1.0.0': false } };
  const r = await lookup('pkg', '1.0.0', answer(200, body));
  assert.equal(r.exists, true);
  assert.equal(r.createdAt, undefined);
  assert.equal(r.publishedAt, undefined);
});

test('AC7: a missing time object leaves both times out', T, async () => {
  const r = await lookup('pkg', '1.0.0', answer(200, { versions: BODY.versions }));
  assert.equal(r.exists, true);
  assert.equal(r.createdAt, undefined);
  assert.equal(r.publishedAt, undefined);
});

test('preinstall and install scripts count as install scripts too', T, async () => {
  for (const script of ['preinstall', 'install', 'postinstall']) {
    const r = await lookup('pkg', '1.0.0', answer(200, { ...BODY, versions: { '1.0.0': { scripts: { [script]: 'node x.js' } } } }));
    assert.equal(r.installScripts, true, script);
  }
});

test('an error status is an error even when the body looks like a package', T, async () => {
  const r = await lookup('pkg', '1.0.0', answer(503, BODY));
  assert.equal(r.exists, false);
  assert.match(r.error ?? '', /503/);
});

test('parts of the answer with the wrong type never make lookup reject', T, async () => {
  for (const body of ['x', 7, [], { versions: null }, { versions: 'x' }, { versions: [] }, { versions: { '1.0.0': null }, time: null }, { versions: { '1.0.0': { scripts: 'x' } }, time: 'x' }]) {
    const r = await lookup('pkg', '1.0.0', answer(200, body));
    assert.equal(typeof r.exists, 'boolean', JSON.stringify(body));
  }
});

test('a native add-on runs a build on install even without a script', T, async () => {
  for (const mark of ['gypfile', 'hasInstallScript']) {
    const r = await lookup('pkg', '1.0.0', answer(200, { ...BODY, versions: { '1.0.0': { [mark]: true } } }));
    assert.equal(r.installScripts, true, mark);
  }
});
