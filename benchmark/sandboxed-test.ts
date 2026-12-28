/** Runs `npm test` in the factory's sandbox, for one of Stryker's faults: node benchmark/sandboxed-test.ts <factory home> */
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { runRepoCommand } from '../src/sandbox/runs.ts';

// Stryker tells its copy of the code which fault to use with this variable. The sandbox passes no variables on.
const fault = process.env.__STRYKER_ACTIVE_MUTANT__;
if (fault !== undefined && !/^\d+$/.test(fault)) throw new Error('unexpected fault number');
const command = `${fault === undefined ? '' : `__STRYKER_ACTIVE_MUTANT__=${fault} `}npm test`;
const r = await runRepoCommand({ sandbox: DEFAULT_CONFIG.sandbox, home: process.argv[2] }, { id: 'tally' }, 'check', command, { cwd: process.cwd(), timeoutMs: 60_000 });
process.stdout.write(r.stdout + r.stderr);
process.exit(r.code ?? 1);
