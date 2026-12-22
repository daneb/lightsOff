import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exec, processesUnder, reapProcessesUnder, type ExecResult } from '../src/sandbox/exec.ts';

const PROMPT_MS = 5_000;
const MB = 'x'.repeat(1024 * 1024);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Resolves with the exec result, or rejects if it does not settle promptly, so a missing abort fails fast. */
const settlesPromptly = (p: Promise<ExecResult>): Promise<ExecResult> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`exec did not settle within ${PROMPT_MS}ms`)), PROMPT_MS);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
};

/** A fresh cwd per call, so the processes the call started can be found by working directory. */
const withSandbox = async (body: (cwd: string) => Promise<void>) => {
  const cwd = mkdtempSync(join(tmpdir(), 'exec-abort-'));
  try {
    await body(cwd);
  } finally {
    await reapProcessesUnder(cwd);
    rmSync(cwd, { recursive: true, force: true });
  }
};

const watchUncaught = () => {
  const seen: unknown[] = [];
  const watcher = (err: unknown) => { seen.push(err); };
  process.on('uncaughtException', watcher);
  return { seen, stop: () => process.off('uncaughtException', watcher) };
};

test('an already-aborted signal stops sleep 30 promptly with aborted: true and leaves no process running', { timeout: 20_000 }, async () => {
  await withSandbox(async (cwd) => {
    const r = await settlesPromptly(exec('sleep', ['30'], { cwd, signal: AbortSignal.abort() }));
    assert.equal(r.aborted, true);
    assert.equal(r.timedOut, false);
    assert.ok(r.durationMs < PROMPT_MS);
    assert.deepEqual(await processesUnder(cwd), []);
  });
});

test('aborting while sleep 30 runs kills it promptly with aborted: true and leaves no process running', { timeout: 20_000 }, async () => {
  await withSandbox(async (cwd) => {
    const ac = new AbortController();
    const running = exec('sleep', ['30'], { cwd, signal: ac.signal });
    await pause(200);
    ac.abort();
    const r = await settlesPromptly(running);
    assert.equal(r.aborted, true);
    assert.equal(r.timedOut, false);
    assert.deepEqual(await processesUnder(cwd), []);
  });
});

test('1 MB of input to a process stopped by an already-aborted signal raises no uncaught EPIPE', { timeout: 20_000 }, async () => {
  const uncaught = watchUncaught();
  try {
    await withSandbox(async (cwd) => {
      const r = await settlesPromptly(exec('sleep', ['30'], { cwd, input: MB, signal: AbortSignal.abort() }));
      await pause(300);
      assert.equal(r.aborted, true);
      assert.deepEqual(uncaught.seen, []);
    });
  } finally {
    uncaught.stop();
  }
});

test('1 MB of input to a process stopped by an abort mid-run raises no uncaught EPIPE', { timeout: 20_000 }, async () => {
  const uncaught = watchUncaught();
  try {
    await withSandbox(async (cwd) => {
      const ac = new AbortController();
      const running = exec('sleep', ['30'], { cwd, input: MB, signal: ac.signal });
      await pause(200);
      ac.abort();
      const r = await settlesPromptly(running);
      await pause(300);
      assert.equal(r.aborted, true);
      assert.deepEqual(uncaught.seen, []);
    });
  } finally {
    uncaught.stop();
  }
});

test('a short command with no signal keeps today\'s result shape with aborted: false', { timeout: 20_000 }, async () => {
  await withSandbox(async (cwd) => {
    const r = await settlesPromptly(exec('sh', ['-c', 'exit 3'], { cwd }));
    assert.deepEqual(Object.keys(r).sort(), ['aborted', 'code', 'durationMs', 'stderr', 'stdout', 'timedOut', 'truncated']);
    assert.equal(r.aborted, false);
    assert.equal(r.code, 3);
    assert.equal(r.timedOut, false);
    assert.equal(r.truncated, false);
  });
});

test('a short command with a never-aborted signal ends with aborted: false and its exit code', { timeout: 20_000 }, async () => {
  await withSandbox(async (cwd) => {
    const r = await settlesPromptly(exec('true', [], { cwd, signal: new AbortController().signal }));
    assert.equal(r.aborted, false);
    assert.equal(r.code, 0);
    assert.equal(r.timedOut, false);
  });
});
