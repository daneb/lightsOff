import { test } from 'node:test';
import assert from 'node:assert/strict';
import { npmRegistry } from '../src/deps/npm.ts';

const T = { timeout: 10_000 };

test('AC4: npmRegistry gives the parsed body for 200, null for 404, and passes redirect "error" and a signal', T, async (t) => {
  const responses = [
    new Response(JSON.stringify({ a: 1 }), { status: 200, headers: { 'content-type': 'application/json' } }),
    new Response('not found', { status: 404 }),
  ];
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => responses.shift()!);

  const first = await npmRegistry('https://registry.npmjs.org/a');
  const second = await npmRegistry('https://registry.npmjs.org/b');

  assert.deepEqual(first, { status: 200, body: { a: 1 } });
  assert.deepEqual(second, { status: 404, body: null });
  const options = fetchMock.mock.calls.map((c) => c.arguments[1] as RequestInit | undefined);
  assert.equal(options.length, 2);
  assert.deepEqual(options.map((o) => o?.redirect), ['error', 'error']);
  assert.deepEqual(options.map((o) => o?.signal instanceof AbortSignal), [true, true]);
});
