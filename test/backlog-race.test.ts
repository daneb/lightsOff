import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const T = { timeout: 10_000 };
const url = new URL('../web/src/views/Backlog.tsx', import.meta.url);
const backlogTsx = existsSync(url) ? readFileSync(url, 'utf8') : '';
type Runner = (task: () => Promise<void>) => Promise<void>;
const load = async (): Promise<() => Runner> =>
  (await import('../web/src/single-flight.ts')).singleFlight;

test('AC1: singleFlight drops a task while another is pending and frees up after settle', T, async () => {
  const singleFlight = await load();
  const run = singleFlight();
  const first = Promise.withResolvers<void>();
  const calls: string[] = [];
  const p1 = run(() => { calls.push('first'); return first.promise; });
  await run(async () => { calls.push('second'); });
  first.resolve();
  await p1;
  await run(async () => { calls.push('third'); });
  assert.deepEqual(calls, ['first', 'third']);
});

test('AC2: singleFlight passes on a rejection and frees up afterwards', T, async () => {
  const singleFlight = await load();
  const run = singleFlight();
  const boom = new Error('boom');
  await assert.rejects(run(async () => { throw boom; }), (e) => e === boom);
  let called = false;
  await run(async () => { called = true; });
  assert.equal(called, true);
});

test('AC2: singleFlight passes on a synchronous throw and frees up afterwards', T, async () => {
  const singleFlight = await load();
  const run = singleFlight();
  const boom = new Error('sync');
  await assert.rejects(run(() => { throw boom; }), (e) => e === boom);
  let called = false;
  await run(async () => { called = true; });
  assert.equal(called, true);
});

test('AC3: separate singleFlight runners are independent', T, async () => {
  const singleFlight = await load();
  const a = singleFlight();
  const b = singleFlight();
  const pending = Promise.withResolvers<void>();
  const pa = a(() => pending.promise);
  let called = false;
  await b(async () => { called = true; });
  assert.equal(called, true);
  pending.resolve();
  await pa;
});

test('AC4: Backlog renders a keyed RepoBacklog per repository', T, () => {
  assert.ok(backlogTsx.includes('<RepoBacklog key={repoId} repoId={repoId}'));
  assert.ok(backlogTsx.includes('{repoId && <RepoBacklog key={repoId} repoId={repoId} go={go} />}'));
  assert.match(backlogTsx, /function RepoBacklog\(\{ repoId, go \}/);
  assert.match(backlogTsx, /<Panel\b[^>]*title=["{]'?Backlog/);
  assert.match(backlogTsx, /<select\b/);
});

test('AC5: Start runs through singleFlight and disables Start buttons while pending', T, () => {
  assert.ok(backlogTsx.includes('useState(singleFlight)'));
  assert.ok(backlogTsx.includes('disabled={starting}'));
  assert.match(backlogTsx, /import \{ singleFlight \} from '\.\.\/single-flight(\.ts)?'/);
  assert.match(backlogTsx, />\s*Start\s*</);
});
