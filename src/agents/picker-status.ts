// What the issue picker is on for, whether a person paused it, and what its latest look did.
import type { FactoryConfig } from '../core/config.ts';
import { githubRepo } from '../safety/merge-policy.ts';
import type { Factory } from './orchestrator.ts';
import { pickerOn } from './picker.ts';

export interface PickerStatus {
  on: string[];     // ids of the GitHub repos the picker is on for
  label: string;    // config.picker.label
  paused: boolean;
  last?: { at: string; started?: string; issue?: number; continued?: string; wait?: string };
}

type StatusFactory = Pick<Factory, 'manifest' | 'readOnly'> & { deps: { ledger: Pick<Factory['deps']['ledger'], 'append' | 'stream'> } };

const STREAM = 'factory';
const isSwitch = (type: string) => type === 'picker.paused' || type === 'picker.unpaused';

export function pickerStatus(factory: StatusFactory, config: Pick<FactoryConfig, 'picker'>): PickerStatus {
  const repos = factory.manifest()?.repos ?? [];
  const on = repos.filter((r) => pickerOn(config, r.id) && githubRepo(r.location) !== undefined).map((r) => r.id);
  const events = factory.deps.ledger.stream(STREAM).filter((e) => e.type.startsWith('picker.'));
  const paused = events.findLast((e) => isSwitch(e.type))?.type === 'picker.paused';
  const status: PickerStatus = { on, label: config.picker.label, paused };
  const latest = events.at(-1);
  if (latest && !isSwitch(latest.type)) status.last = { at: latest.ts, ...(latest.payload as object) };
  return status;
}

export function switchPicker(factory: StatusFactory, on: boolean): void {
  if (factory.readOnly) throw Object.assign(new Error('the factory is read-only'), { status: 409 });
  factory.deps.ledger.append({ stream: STREAM, type: on ? 'picker.unpaused' : 'picker.paused', actor: 'user', payload: {} });
}
