import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keepAwake } from '../src/agents/keep-awake.ts';

/** A factory whose runs the test sets; `send` sends a ledger event, and `log` records each hold and its end. */
function setup(platform = 'darwin') {
  const runs: Record<string, { status: string }> = {};
  const listeners: ((e: { type: string }) => void)[] = [], log: string[] = [];
  const factory = { projector: { state: { runs } }, deps: { ledger: { subscribe: (f: (e: { type: string }) => void) => { listeners.push(f); return () => {}; } } } };
  keepAwake(factory as never, { platform, hold: () => { log.push('hold'); return { stop: () => { log.push('stop'); } }; } });
  const send = (type: string, id: string, status: string) => { runs[id] = { status }; for (const f of listeners) f({ type }); };
  return { log, send };
}

test('keep awake: holds from the first run to the end of the last', () => {
  const s = setup();
  s.send('run.started', 'a', 'running');
  s.send('run.started', 'b', 'running');
  s.send('run.completed', 'a', 'completed');
  assert.deepEqual(s.log, ['hold']);
  s.send('run.completed', 'b', 'failed');
  assert.deepEqual(s.log, ['hold', 'stop']);
  s.send('run.started', 'c', 'running');
  assert.deepEqual(s.log, ['hold', 'stop', 'hold']);
});

test('keep awake: a run that waits for a person lets the Mac sleep', () => {
  const s = setup();
  s.send('run.started', 'a', 'running');
  s.send('run.awaiting-approval', 'a', 'awaiting-approval');
  assert.deepEqual(s.log, ['hold', 'stop']);
  s.send('run.approved', 'a', 'running');
  assert.deepEqual(s.log, ['hold', 'stop', 'hold']);
});

test('keep awake: does nothing on other systems', () => {
  const s = setup('linux');
  s.send('run.started', 'a', 'running');
  assert.deepEqual(s.log, []);
});
