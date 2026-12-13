import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLock, FactoryLockedError } from '../src/core/lock.ts';

test('lock: a live holder blocks a second factory; a stale lock is replaced', () => {
  const home = mkdtempSync(join(tmpdir(), 'lightsoff-lock-'));
  writeFileSync(join(home, 'factory.lock'), String(process.ppid)); // a live process that isn't us
  assert.throws(() => acquireLock(home), FactoryLockedError);

  writeFileSync(join(home, 'factory.lock'), '999999'); // no such process
  const release = acquireLock(home);
  assert.ok(existsSync(join(home, 'factory.lock')));
  release();
  assert.ok(!existsSync(join(home, 'factory.lock')));
});
