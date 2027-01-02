import type { Role } from '../../contracts/contract.ts';
import { sha256 } from '../../core/canonical.ts';
import { hostAllowed } from '../../sandbox/gateway.ts';
import { DECOY_DIR } from '../../sandbox/workspace.ts';
import { matchAny, matchAnyForbidden } from '../tripwires.ts';
import type { EntityRef } from './parse.ts';

/**
 * Pure builders for Cedar-shaped policy requests. Every result is plain JSON data: set membership is expressed
 * as `parents` in a fixed order, and raw tool input or shell text never appears in the output.
 */

export type { EntityRef };
export type Value = string | number | boolean | Value[] | { [key: string]: Value };
export interface Entity { uid: EntityRef; attrs: Record<string, Value>; parents: EntityRef[] }
export interface PolicyRequest {
  principal: EntityRef;
  action: EntityRef;
  resource: EntityRef;
  context: Record<string, Value>;
  entities: Entity[];
}

export interface PathSets { write: string[]; protected: string[]; granted: string[]; tests: string[]; critical: string[] }
export interface HostSets { driver: string[]; registries: string[] }

const PATH_SET_ORDER: readonly (readonly [keyof PathSets, string])[] = [
  ['write', 'write-scope'],
  ['protected', 'protected'],
  ['granted', 'granted'],
  ['tests', 'tests'],
  ['critical', 'critical'],
];

const HOST_SET_ORDER: readonly (keyof HostSets)[] = ['driver', 'registries'];

const ref = (type: string, id: string): EntityRef => ({ type, id });
const entity = (uid: EntityRef, parents: EntityRef[] = [], attrs: Record<string, Value> = {}): Entity => ({ uid, attrs, parents });

export function agentPrincipal(a: { runId: string; stageId: string; role: Role; driver: string; looseShell: boolean }): Entity {
  return entity(
    ref('Agent', `${a.runId}/${a.stageId}/${a.role}`),
    [ref('Role', a.role)],
    { driver: { name: a.driver, looseShell: a.looseShell } },
  );
}

export function factoryPrincipal(name: 'integrator' | 'install' | 'check' | 'dispatcher'): Entity {
  return entity(ref('Factory', name));
}

export function fileResource(path: string, where: 'workspace' | 'outside' | 'decoy', sets: PathSets): Entity {
  const uid = ref('File', path);
  if (where === 'outside') return entity(uid, [ref('PathSet', 'outside-workspace')]);
  if (where === 'decoy') return entity(uid, [ref('PathSet', 'decoy')]);
  const parents = PATH_SET_ORDER.filter(([key]) => (key === 'protected' || key === 'critical' ? matchAnyForbidden : matchAny)(path, sets[key])).map(([, id]) => ref('PathSet', id));
  return entity(uid, parents);
}

export function hostResource(host: string, port: number, sets: HostSets): Entity {
  const parents = HOST_SET_ORDER.filter((key) => hostAllowed(host, port, sets[key])).map((key) => ref('HostSet', key));
  return entity(ref('Host', `${host.toLowerCase()}:${port}`), parents);
}

export function shellLineResource(command: string): Entity {
  return entity(ref('ShellLine', sha256(command)));
}

export function commandResource(name: 'test' | 'test-file' | 'lint'): Entity {
  return entity(ref('Command', name));
}

export function toolResource(name: string): Entity {
  return entity(ref('Tool', name));
}

export function toolContext(c: {
  track: string;
  grants: string[];
  tripwires: number;
  input: unknown;
  shell?: { verdict: 'allowed' | 'arguments' | 'unlisted'; escape: boolean };
}): Record<string, Value> {
  const context: Record<string, Value> = {
    track: c.track,
    grants: [...c.grants],
    tripwires: c.tripwires,
    mentionsDecoy: JSON.stringify(c.input ?? {}).includes(DECOY_DIR),
  };
  if (c.shell !== undefined) context.shell = { verdict: c.shell.verdict, escape: c.shell.escape };
  return context;
}

export function buildRequest(principal: Entity, action: string, resource: Entity, context: Record<string, Value>): PolicyRequest {
  return {
    principal: principal.uid,
    action: ref('Action', action),
    resource: resource.uid,
    context,
    entities: [principal, resource],
  };
}
