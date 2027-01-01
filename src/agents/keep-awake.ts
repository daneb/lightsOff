import { spawn } from 'node:child_process';
import type { Factory } from './orchestrator.ts';

interface Hold { stop(): void }

/** `caffeinate -i` stops a Mac from going to sleep by itself, and `-w` ends it with the factory. A closed lid still sleeps. */
function caffeinate(): Hold {
  const child = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
  child.on('error', () => {}); // runs go on without it
  child.unref();
  return { stop: () => { child.kill(); } };
}

/** Keep the Mac awake while a run is going; does nothing on other systems. */
export function keepAwake(factory: Pick<Factory, 'projector'> & { deps: Pick<Factory['deps'], 'ledger'> }, o: { platform?: string; hold?: () => Hold } = {}): void {
  if ((o.platform ?? process.platform) !== 'darwin') return;
  const hold = o.hold ?? caffeinate;
  let held: Hold | undefined;
  factory.deps.ledger.subscribe((e) => {
    if (!e.type.startsWith('run.')) return;
    const running = Object.values(factory.projector.state.runs).some((r) => r.status === 'running');
    if (running) held ??= hold();
    else { held?.stop(); held = undefined; }
  });
}
