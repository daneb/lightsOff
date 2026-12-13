import { spawn } from 'node:child_process';

export interface ExecOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
  input?: string;
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
  signal?: AbortSignal;
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  aborted: boolean;
  durationMs: number;
}

/**
 * Bounded process execution: own process group (so the whole tree can be killed),
 * wall-clock timeout, output cap, abort signal. Never uses a shell unless asked.
 */
export function exec(cmd: string, args: string[], opts: ExecOptions): Promise<ExecResult> {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const max = opts.maxOutputBytes ?? 5_000_000;
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let timedOut = false;
    let truncated = false;
    let aborted = false;
    const buffers = { stdout: '', stderr: '' };

    const killTree = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };

    const onData = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      bytes += chunk.length;
      if (bytes > max) {
        truncated = true;
        killTree();
        return;
      }
      if (stream === 'stdout') stdout += text;
      else stderr += text;
      if (opts.onLine) {
        buffers[stream] += text;
        const lines = buffers[stream].split('\n');
        buffers[stream] = lines.pop() ?? '';
        for (const line of lines) opts.onLine(line, stream);
      }
    };
    child.stdout.on('data', onData('stdout'));
    child.stderr.on('data', onData('stderr'));

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree();
        }, opts.timeoutMs)
      : undefined;
    const onAbort = () => {
      aborted = true;
      killTree();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      stderr += String(err);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (opts.onLine) {
        if (buffers.stdout) opts.onLine(buffers.stdout, 'stdout');
        if (buffers.stderr) opts.onLine(buffers.stderr, 'stderr');
      }
      resolvePromise({ code, stdout, stderr, timedOut, truncated, aborted, durationMs: Date.now() - started });
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

/** Run a repository command string (e.g. the test command) through sh, bounded. */
export function execShell(command: string, opts: ExecOptions): Promise<ExecResult> {
  return exec('/bin/sh', ['-c', command], opts);
}
