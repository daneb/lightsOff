import type { DriverName, FactoryConfig } from '../core/config.ts';
import { ClaudeCodeDriver } from './claude-code.ts';
import { CopilotDriver } from './copilot.ts';
import { MockDriver } from './mock.ts';
import { PiDriver } from './pi.ts';
import type { Driver } from './types.ts';

export class DriverRegistry {
  readonly #drivers: Map<DriverName, Driver>;
  readonly #config: FactoryConfig;
  manifestDriver: DriverName | undefined;

  constructor(config: FactoryConfig, overrides: Partial<Record<DriverName, Driver>> = {}) {
    this.#config = config;
    this.#drivers = new Map<DriverName, Driver>([
      ['claude-code', overrides['claude-code'] ?? new ClaudeCodeDriver(config.drivers.claudeCode)],
      ['copilot', overrides.copilot ?? new CopilotDriver(config.drivers.copilot)],
      ['pi', overrides.pi ?? new PiDriver(config.drivers.pi)],
      ['mock', overrides.mock ?? new MockDriver()],
    ]);
  }

  get(name: DriverName): Driver {
    const d = this.#drivers.get(name);
    if (!d) throw new Error(`unknown driver ${name}`);
    return d;
  }

  /** Per-role override → configured default → driver verified by the Analyst → mock. */
  forRole(role: string): Driver {
    const name = this.#config.drivers.perRole[role] ?? (this.#config.drivers.default === 'manifest' ? this.manifestDriver ?? 'mock' : this.#config.drivers.default);
    return this.get(name);
  }
}
