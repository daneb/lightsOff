import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { BlobStore } from '../core/blobs.ts';
import type { FactoryConfig } from '../core/config.ts';
import { Ledger } from '../core/ledger.ts';
import { Telemetry } from '../core/telemetry.ts';
import { DriverRegistry } from '../drivers/registry.ts';
import { CredentialIssuer } from '../sandbox/credential.ts';
import { loadPolicies, type PolicySet } from '../safety/policy/load.ts';
import type { Driver } from '../drivers/types.ts';
import type { DriverName } from '../core/config.ts';
import { npmRegistry } from '../deps/npm.ts';
import type { FetchJson } from '../deps/registry.ts';
import type { SleepWatch } from './sleep-watch.ts';

/** Everything an agent-orchestrating module needs, passed explicitly (no globals). */
export interface FactoryDeps {
  config: FactoryConfig;
  ledger: Ledger;
  blobs: BlobStore;
  drivers: DriverRegistry;
  telemetry: Telemetry;
  /** The one stage-credential issuer for this process: every agent turn issues from it. */
  credentials: CredentialIssuer;
  /** The policy set loaded at startup; its hash is named on every turn, commit and pull request. */
  policies: PolicySet;
  /** How the security step reads the npm registry; read at call time so tests can replace it. */
  npmRegistry: FetchJson;
  /** Whether the machine has an internet connection; always true unless the server wires in a real probe. */
  online: () => Promise<boolean>;
  /** When the machine slept; it never does unless the server wires in a real watch. */
  sleep: Pick<SleepWatch, 'sleptSince' | 'settled'>;
}

export function createDeps(config: FactoryConfig, driverOverrides: Partial<Record<DriverName, Driver>> = {}): FactoryDeps {
  const policies = loadPolicies();
  mkdirSync(config.home, { recursive: true });
  const ledger = new Ledger(join(config.home, 'ledger.db'));
  return {
    config,
    ledger,
    blobs: new BlobStore(join(config.home, 'blobs', 'sha256')),
    drivers: new DriverRegistry(config, driverOverrides),
    telemetry: new Telemetry(ledger, config.telemetry),
    credentials: new CredentialIssuer(),
    policies,
    npmRegistry,
    online: async () => true,
    sleep: { sleptSince: () => 0, settled: async () => {} },
  };
}
