import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { FIRST_LOOK_MS, MAX_POLL_MS, MIN_POLL_MS, Picker, pollEvery } from '../src/agents/picker-loop.ts';

const T = { timeout: 10_000 };
const SRC = join(import.meta.dirname, '..', 'src');
const settle = () => new Promise((r) => setImmediate(() => setImmediate(r)));

/** A picker that is on for one repo and offline: every look asks `online` once and starts nothing. A slow look goes on until `end`. */
function setup(t: TestContext, o: { slow?: boolean; append?: () => void } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let looks = 0, answer = (_online: boolean) => {};
  const factory: any = {
    readOnly: false, quotaHold: null,
    manifest: () => ({ repos: [{ id: 'app', location: 'https://github.com/acme/app.git' }], permissions: { branchPrefix: 'factory/' } }),
    projector: { state: { works: {}, runs: {} } },
    deps: { online: () => { looks++; return o.slow ? new Promise((r) => { answer = r; }) : Promise.resolve(false); }, ledger: { stream: () => [], append: () => o.append?.() } },
  };
  const config = { picker: { ...DEFAULT_CONFIG.picker, repos: { app: true }, pollMs: 120_000 } };
  const picker = new Picker(factory, config, { gh: async () => { throw new Error('no call expected'); } });
  t.after(() => picker.stop());
  return { picker, config, looks: () => looks, pass: async (ms: number) => { t.mock.timers.tick(ms); await settle(); }, end: async () => { answer(false); await settle(); } };
}

test('AC1: pollEvery keeps the time between looks within its bounds, and uses the default for anything else', T, () => {
  assert.deepEqual([FIRST_LOOK_MS, MIN_POLL_MS, MAX_POLL_MS], [5_000, 60_000, 86_400_000]);
  const cases: [unknown, number][] = [[120_000, 120_000], [60_000, 60_000], [59_999, 60_000], [0, 60_000], [-1, 60_000], [86_400_000, 86_400_000], [86_400_001, 86_400_000], [1e12, 86_400_000],
    [NaN, 300_000], [Infinity, 300_000], [-Infinity, 300_000], ['120000', 300_000], [null, 300_000], [undefined, 300_000]];
  for (const [given, expected] of cases) assert.equal(pollEvery(given), expected, String(given));
});
test('AC2: the first look comes 5 seconds after start, and the next ones pollMs apart', T, async (t) => {
  const h = setup(t);
  h.picker.start();
  for (const [ms, looks] of [[4_999, 0], [1, 1], [119_999, 1], [1, 2]]) {
    await h.pass(ms);
    assert.equal(h.looks(), looks);
  }
  h.config.picker.pollMs = 1;
  await h.pass(120_000);
  assert.equal(h.looks(), 3);
  await h.pass(59_999);
  assert.equal(h.looks(), 3, 'pollMs is read again after each look, and bounded');
  await h.pass(1);
  assert.equal(h.looks(), 4);
});
test('AC3: the wait for the next look begins when a look ends', T, async (t) => {
  const h = setup(t, { slow: true });
  h.picker.start();
  await h.pass(5_000);
  await h.pass(600_000);
  await h.pass(60_000);
  assert.equal(h.looks(), 1, 'no second look while the first one goes on');
  await h.end();
  await h.pass(119_999);
  assert.equal(h.looks(), 1);
  await h.pass(1);
  assert.equal(h.looks(), 2);
});
test('AC4: stop ends the looks, also when a look is going on; starting again never makes two timers', T, async (t) => {
  const h = setup(t, { slow: true });
  h.picker.stop();
  h.picker.start();
  h.picker.start();
  h.picker.stop();
  await h.pass(600_000);
  assert.equal(h.looks(), 0, 'stopped before the first look');
  h.picker.start();
  await h.pass(5_000);
  h.picker.stop();
  await h.end();
  await h.pass(600_000);
  assert.equal(h.looks(), 1, 'stopped during a look');
  h.picker.start();
  await h.pass(5_000);
  h.picker.start();
  await h.end();
  await h.pass(5_000);
  assert.equal(h.looks(), 3, 'started again during a look');
  await h.end();
  await h.pass(119_999);
  assert.equal(h.looks(), 3, 'one timer');
});
test('AC5: a look that fails is logged and the next one still comes', T, async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  let broken = true;
  const h = setup(t, { append: () => { if (broken) throw new Error('disk full'); } });
  h.picker.start();
  await h.pass(5_000);
  assert.equal(log.mock.callCount(), 1);
  assert.match(log.mock.calls[0].arguments.map(String).join(' '), /disk full/);
  broken = false;
  await h.pass(120_000);
  assert.deepEqual([h.looks(), log.mock.callCount()], [2, 1]);
});
test('AC6: a started picker does not keep the process alive', T, (t) => {
  const timeouts = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const before = timeouts();
  const picker = new Picker({} as any, { picker: DEFAULT_CONFIG.picker }, { gh: async () => ({ code: 0, stdout: '', stderr: '' }) });
  t.after(() => picker.stop());
  picker.start();
  assert.equal(timeouts(), before);
});

/** Run the real server on `port` with Picker.start replaced by a line of output; ends at `until` or when the server exits. */
async function serve(port: number, until: RegExp) {
  const home = mkdtempSync(join(tmpdir(), 'lightsoff-picker-'));
  const preload = join(home, 'preload.mjs');
  writeFileSync(preload, `import { Picker } from ${JSON.stringify(pathToFileURL(join(SRC, 'agents', 'picker-loop.ts')).href)};\nPicker.prototype.start = () => console.log('PICKER STARTED');\n`);
  const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, join(SRC, 'server', 'main.ts')], { env: { ...process.env, FACTORY_HOME: join(home, '.factory'), FACTORY_PORT: String(port) } });
  let out = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out += d; if (until.test(out)) child.kill(); });
  await new Promise((done) => child.on('close', done));
  return out;
}
test('AC7: the server starts the picker once it listens, and not when its port is taken', { timeout: 60_000 }, async (t) => {
  const taken = createServer();
  const port = await new Promise<number>((r) => taken.listen(0, '127.0.0.1', () => r((taken.address() as { port: number }).port)));
  t.after(() => taken.close());
  const refused = await serve(port, /never/);
  assert.match(refused, /is in use by another program/);
  assert.doesNotMatch(refused, /PICKER STARTED/);
  await new Promise((r) => taken.close(r));
  const out = await serve(port, /ledger: /);
  assert.equal(out.match(/PICKER STARTED/g)?.length, 1, out);
});
