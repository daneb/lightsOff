import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';

/**
 * One factory process per home directory. A second process writing the same ledger is how the
 * server lost track of its head and crashed, so the server takes this lock before it opens the ledger.
 */
export class FactoryLockedError extends Error {
  readonly pid: number;
  readonly path: string;
  constructor(pid: number, path: string) {
    super(`another lightsOff process (pid ${pid}) is already using this factory home. Stop it first, or point this one elsewhere with FACTORY_HOME. Lock: ${path}`);
    this.pid = pid;
    this.path = path;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

/** Take the lock, or throw FactoryLockedError if a live process holds it. Stale locks are replaced. */
export function acquireLock(home: string): () => void {
  mkdirSync(home, { recursive: true });
  const path = join(home, 'factory.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      const release = () => {
        try {
          if (readFileSync(path, 'utf8').trim() === String(process.pid)) rmSync(path, { force: true });
        } catch { /* already gone */ }
      };
      process.once('exit', release);
      return release;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      const pid = Number(readFileSync(path, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) throw new FactoryLockedError(pid, path);
      rmSync(path, { force: true }); // stale: the holder is gone
    }
  }
  throw new Error(`could not take the factory lock at ${path}`);
}
