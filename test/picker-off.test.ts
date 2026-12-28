import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { Picker } from '../src/agents/picker-loop.ts';

const settle = () => new Promise((r) => setImmediate(() => setImmediate(r)));

for (const [name, picker, looksAtGitHub] of [
  ['the default settings', DEFAULT_CONFIG.picker, false],
  ['every repo set to false', { ...DEFAULT_CONFIG.picker, repos: { app: false } }, false],
  ['one repo turned on, to show that this test notices it', { ...DEFAULT_CONFIG.picker, repos: { app: true } }, true],
] as const) {
  test(`a started picker with ${name} ${looksAtGitHub ? 'asks GitHub and records it' : 'never calls gh and records nothing'}`, { timeout: 10_000 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let looks = 0, calls = 0, events = 0;
    const factory: any = {
      readOnly: false, quotaHold: null,
      manifest: () => { looks++; return { repos: [{ id: 'app', location: 'https://github.com/acme/app.git' }], permissions: { branchPrefix: 'factory/' } }; },
      projector: { state: { works: {}, runs: {} } },
      deps: { online: async () => true, ledger: { stream: () => [], append: () => { events++; } } },
    };
    const p = new Picker(factory, { picker }, { gh: async () => { calls++; return { code: 0, stdout: '[]', stderr: '' }; } });
    t.after(() => p.stop());
    p.start();
    for (const ms of [5_000, picker.pollMs, picker.pollMs]) { t.mock.timers.tick(ms); await settle(); }
    assert.ok(looks >= 3, 'it did look three times');
    assert.deepEqual([calls > 0, events > 0], [looksAtGitHub, looksAtGitHub]);
  });
}
