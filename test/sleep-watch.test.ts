import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SleepWatch } from '../src/agents/sleep-watch.ts';

const MIN = 60_000;

/** A watch on a clock that only moves when told to; each wait moves it by `steps` first, then by the time asked for. */
function setup(steps: number[] = []) {
  let now = 1_000_000;
  const waits: number[] = [];
  const watch = new SleepWatch({
    now: () => now,
    wait: async (ms, signal) => { signal?.throwIfAborted(); waits.push(ms); now += ms + (steps.shift() ?? 0); },
  });
  const run = (ms: number) => { for (let t = 0; t < ms; t += 5_000) { now += 5_000; watch.tick(); } };
  return { watch, waits, run, sleep: (ms: number) => { now += ms; }, now: () => now };
}

test('sleep watch: ticks on time, or a little late, are no sleep', () => {
  const s = setup(), from = s.now();
  s.run(10 * MIN);
  s.sleep(20_000);
  s.watch.tick();
  assert.equal(s.watch.sleptSince(from), 0);
});

test('sleep watch: a late tick counts as sleep, also when the question comes before the tick', () => {
  const s = setup(), from = s.now();
  s.run(MIN);
  s.sleep(15 * MIN);
  assert.equal(s.watch.sleptSince(from), 15 * MIN);
  s.run(MIN);
  s.sleep(5 * MIN);
  s.watch.tick();
  assert.equal(s.watch.sleptSince(from), 20 * MIN);
});

test('sleep watch: sleep before the time asked about does not count', () => {
  const s = setup();
  s.sleep(15 * MIN);
  s.watch.tick();
  assert.equal(s.watch.sleptSince(s.now()), 0);
});

test('sleep watch: settled waits for two minutes awake, and starts again after another sleep', async () => {
  const calm = setup();
  await calm.watch.settled();
  assert.equal(calm.waits.length, 24);
  const restless = setup([0, 0, 15 * MIN]);
  await restless.watch.settled();
  assert.equal(restless.waits.length, 3 + 24);
});

test('sleep watch: settled ends when the run is cancelled', async () => {
  await assert.rejects(setup().watch.settled(AbortSignal.abort()));
});
