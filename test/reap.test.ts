import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processesUnder, reapProcessesUnder } from '../src/sandbox/exec.ts';

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleeper = (cwd: string) => {
  // Detached and unreferenced, like a background shell that left the agent's process group.
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd, detached: true, stdio: 'ignore' });
  child.unref();
  return child.pid!;
};

test('a process left running inside a stage worktree is found and killed; one next door is not', { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'reap-'));
  const stage = join(root, 'st_a'); const nested = join(stage, 'web'); const sibling = join(root, 'st_a2');
  for (const d of [nested, sibling]) mkdirSync(d, { recursive: true });
  const inStage = sleeper(nested);
  const nextDoor = sleeper(sibling);
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual((await processesUnder(stage)).map((p) => p.pid), [inStage]);
    const reaped = await reapProcessesUnder(stage);
    assert.deepEqual(reaped.map((p) => p.pid), [inStage]);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(alive(inStage), false);
    assert.equal(alive(nextDoor), true, 'a sibling directory with a shared prefix is not inside');
  } finally {
    for (const pid of [inStage, nextDoor]) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
});
