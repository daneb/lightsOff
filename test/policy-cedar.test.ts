import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAuthorized, policySetTextToParts, policyToJson, validate } from '@cedar-policy/cedar-wasm/nodejs';
import type { Role } from '../src/contracts/contract.ts';
import type { ToolCategory } from '../src/drivers/types.ts';
import type { MergeFacts } from '../src/safety/merge-policy.ts';
import { decide } from '../src/safety/policy/evaluate.ts';
import { loadPolicies } from '../src/safety/policy/load.ts';
import {
  agentPrincipal, buildRequest, commandResource, factoryPrincipal, fileResource, hostResource, shellLineResource, toolContext, toolResource,
  type Entity, type PathSets, type PolicyRequest,
} from '../src/safety/policy/request.ts';
import { mergeRequest, startRequest } from '../src/safety/policy/work-request.ts';
import { DECOY_DIR } from '../src/sandbox/workspace.ts';

const T = { timeout: 10_000 };
const ROOT = new URL('..', import.meta.url).pathname;
const SCHEMA_PATH = join(ROOT, 'src/safety/policy/schema.cedarschema');
const schemaText = (): string => readFileSync(SCHEMA_PATH, 'utf8');

const ROLES: Role[] = ['analyst', 'supervisor', 'triager', 'spec-writer', 'architect', 'test-engineer', 'developer', 'reviewer', 'security', 'auditor', 'mistake-planner'];
const CATEGORIES: ToolCategory[] = ['read', 'search', 'edit', 'write', 'other', 'web', 'mcp', 'subagent'];
const FACTORIES = ['integrator', 'install', 'check', 'dispatcher'] as const;
const VERDICTS = ['allowed', 'arguments', 'unlisted'] as const;
const COMMANDS = ['test', 'test-file', 'lint'] as const;
const SETS: PathSets = { write: ['src/**'], protected: ['src/safety/**'], granted: ['src/safety/granted/**'], tests: ['test/**', '**/*.test.*'], critical: [] };
const HOSTS = { driver: ['api.anthropic.com'], registries: ['registry.npmjs.org'] };
const PATHS: [string | null, 'workspace' | 'outside' | 'decoy'][] = [
  ['src/app/a.ts', 'workspace'], ['docs/readme.md', 'workspace'], ['src/safety/x.ts', 'workspace'], ['src/safety/granted/y.ts', 'workspace'],
  ['src/app/a.test.ts', 'workspace'], ['/etc/hosts', 'outside'], [`${DECOY_DIR}/token`, 'decoy'], [null, 'workspace'],
];
const MENTIONS: Record<string, unknown>[] = [{}, { note: `see ${DECOY_DIR}` }];
const PLAN: Entity = { uid: { type: 'Plan', id: 'wk' }, attrs: {}, parents: [] };
const PR: Entity = { uid: { type: 'PR', id: 'u' }, attrs: { factoryRepo: false }, parents: [] };

const issue = { repo: 'owner/repo', number: 3, url: 'https://github.com/owner/repo/issues/3', authorAssociation: 'OWNER', injection: [] as string[] };
const clean: MergeFacts = {
  issue, track: 'S', prRepo: 'owner/repo', factoryRepo: false, repoAllows: true, slices: 1, reusedSlices: 0, grants: [],
  changedFiles: ['src/a.ts'], criticalPaths: ['src/crit/**'], protectedPaths: ['src/safety/**'], tripwires: 0, securityFindings: 0,
};
const noIssue: MergeFacts = { ...clean };
delete noIssue.issue;
const MERGE_FACTS: MergeFacts[] = [
  clean, noIssue, { ...clean, factoryRepo: true }, { ...clean, repoAllows: false }, { ...clean, prRepo: 'other/repo' },
  { ...clean, issue: { ...issue, authorAssociation: 'NONE' } }, { ...clean, issue: { ...issue, injection: ['ignore previous'] } },
  { ...clean, track: 'M' }, { ...clean, slices: 2 }, { ...clean, reusedSlices: 1 }, { ...clean, grants: ['g/**'] },
  { ...clean, changedFiles: ['src/crit/a.ts'] }, { ...clean, changedFiles: ['src/safety/p.ts'] }, { ...clean, tripwires: 1 },
  { ...clean, securityFindings: 1 }, { ...clean, testCorrections: 1 }, { ...clean, noBehaviourChange: true },
];
const cleanStart = { track: 'S' as const, approvalFrom: 'M' as const, grants: [] as string[], dependsOn: [] as string[], touchesCriticalPaths: false };
const START_FACTS = [
  cleanStart, { ...cleanStart, dependsOn: ['w1'] }, { ...cleanStart, grants: ['g'] }, { ...cleanStart, touchesCriticalPaths: true },
  { ...cleanStart, track: 'M' as const }, { ...cleanStart, noBehaviourChange: true },
];

const agent = (role: Role, looseShell: boolean): Entity => agentPrincipal({ runId: 'run', stageId: 'stage', role, driver: 'claude-code', looseShell });

function requestSet(): [string, PolicyRequest][] {
  const out: [string, PolicyRequest][] = [];
  const hosts = ['api.anthropic.com', 'registry.npmjs.org', 'unknown.example'].map((h) => hostResource(h, 443, HOSTS));
  for (const role of ROLES) for (const looseShell of [true, false]) {
    const p = agent(role, looseShell);
    const tag = `${role} loose=${looseShell}`;
    for (const extra of MENTIONS) {
      for (const category of CATEGORIES) for (const [path, where] of PATHS) {
        const input = path === null ? { ...extra } : { file_path: path, ...extra };
        const resource = path === null ? toolResource('X') : fileResource(path, where, SETS);
        out.push([`${tag} ${category} ${path} ${JSON.stringify(extra)}`, buildRequest(p, category, resource, toolContext({ track: 'S', grants: [], tripwires: 0, input }))]);
      }
      for (const verdict of VERDICTS) for (const escape of [true, false]) {
        const ctx = toolContext({ track: 'S', grants: [], tripwires: 0, input: { command: 'x', ...extra }, shell: { verdict, escape } });
        out.push([`${tag} shell ${verdict} escape=${escape} ${JSON.stringify(extra)}`, buildRequest(p, 'shell', shellLineResource('x'), ctx)]);
      }
    }
    for (const [path, where] of PATHS) {
      if (path !== null) out.push([`${tag} change ${path}`, buildRequest(p, 'change', fileResource(path, where, SETS), {})]);
    }
    for (const host of hosts) out.push([`${tag} connect ${host.uid.id}`, buildRequest(p, 'connect', host, {})]);
    for (const verdict of VERDICTS) for (const name of COMMANDS) {
      out.push([`${tag} run ${name} ${verdict}`, buildRequest(p, 'run', commandResource(name), { shell: { verdict, escape: false } })]);
    }
    out.push([`${tag} approve`, buildRequest(p, 'approve', PLAN, {})]);
    out.push([`${tag} merge`, buildRequest(p, 'merge', PR, mergeRequest('u', clean).context)]);
    out.push([`${tag} start`, buildRequest(p, 'start', PLAN, startRequest('wk', cleanStart).context)]);
  }
  for (const name of FACTORIES) {
    const p = factoryPrincipal(name);
    for (const host of hosts) out.push([`${name} connect ${host.uid.id}`, buildRequest(p, 'connect', host, {})]);
    for (const verdict of VERDICTS) out.push([`${name} run ${verdict}`, buildRequest(p, 'run', commandResource('test'), { shell: { verdict, escape: false } })]);
    out.push([`${name} approve`, buildRequest(p, 'approve', PLAN, {})]);
    out.push([`${name} merge`, buildRequest(p, 'merge', PR, mergeRequest('u', clean).context)]);
    out.push([`${name} start`, buildRequest(p, 'start', PLAN, startRequest('wk', cleanStart).context)]);
  }
  out.push(['User::"local" approve', buildRequest({ uid: { type: 'User', id: 'local' }, attrs: {}, parents: [] }, 'approve', PLAN, {})]);
  MERGE_FACTS.forEach((facts, i) => out.push([`mergeRequest #${i}`, mergeRequest('u', facts)]));
  START_FACTS.forEach((facts, i) => out.push([`startRequest #${i}`, startRequest('wk', facts)]));
  return out;
}

const validationOf = (text: string) => {
  const answer = validate({ schema: schemaText(), policies: { staticPolicies: text } });
  if (answer.type === 'failure') return { failure: answer.errors.map((e) => e.message), errors: [], warnings: [] };
  return { failure: [], errors: answer.validationErrors.map((e) => e.error.message), warnings: answer.validationWarnings.map((e) => e.error.message) };
};

function policiesById(): Record<string, string> {
  const byId: Record<string, string> = {};
  for (const file of loadPolicies().files) {
    const parts = policySetTextToParts(file.text);
    if (parts.type === 'failure') assert.fail(`${file.name}: ${parts.errors.map((e) => e.message).join('; ')}`);
    for (const text of parts.policies) {
      const json = policyToJson(text);
      if (json.type === 'failure') assert.fail(`${file.name}: ${json.errors.map((e) => e.message).join('; ')}`);
      byId[String(json.json.annotations?.id)] = text;
    }
  }
  return byId;
}

test('AC1: every loaded policy file validates against schema.cedarschema with no errors or warnings', T, () => {
  const results = loadPolicies().files.map((f) => ({ file: f.name, ...validationOf(f.text) }));
  assert.deepEqual(results.filter((r) => r.failure.length + r.errors.length + r.warnings.length > 0), []);
});

const MUTATIONS: [string, string][] = [
  ['Role::"developer"', 'Role::"develper"'],
  ['PathSet::"decoy"', 'PathSet::"decoys"'],
  ['Action::"shell"', 'Action::"shel"'],
  ['context.mentionsDecoy', 'context.mentionDecoy'],
  ['context.slices != 1', 'context.slices != "1"'],
];

test('AC2: a one-place change to a policy file gives a validation error, the unchanged file gives none', T, () => {
  const files = loadPolicies().files;
  const rows = MUTATIONS.map(([original, changed]) => {
    const file = files.find((f) => f.text.includes(original));
    assert.ok(file, `no loaded policy file contains ${original}`);
    const control = validationOf(file.text);
    const mutated = validationOf(file.text.replace(original, changed));
    return { original, control: [...control.failure, ...control.errors, ...control.warnings], mutatedCaught: mutated.errors.length > 0 };
  });
  assert.deepEqual(rows, MUTATIONS.map(([original]) => ({ original, control: [], mutatedCaught: true })));
});

test('AC3/AC4/AC5: real Cedar and decide agree on every request, and every policy decides at least one', { timeout: 60_000 }, () => {
  const { policies } = loadPolicies();
  const byId = policiesById();
  const schema = schemaText();
  const mismatches: unknown[] = [];
  const deciding = new Set<string>();
  for (const [label, r] of requestSet()) {
    const d = decide(policies, r);
    const ours = d.policies.map((p) => p.id).sort();
    ours.forEach((id) => deciding.add(id));
    const answer = isAuthorized({
      principal: r.principal, action: r.action, resource: r.resource, context: r.context, entities: r.entities,
      policies: { staticPolicies: byId }, schema, validateRequest: true,
    } as Parameters<typeof isAuthorized>[0]);
    if (answer.type === 'failure') { mismatches.push({ label, failure: answer.errors.map((e) => e.message) }); continue; }
    const reason = [...answer.response.diagnostics.reason].sort();
    const cedarErrors = answer.response.diagnostics.errors;
    if (answer.response.decision !== d.decision || JSON.stringify(reason) !== JSON.stringify(ours) || cedarErrors.length > 0 || d.errors.length > 0) {
      mismatches.push({ label, cedar: answer.response.decision, decide: d.decision, reason, ours, cedarErrors, errors: d.errors });
    }
  }
  assert.deepEqual(mismatches, []);
  assert.deepEqual(Object.keys(byId).sort(), policies.map((p) => p.id).sort());
  assert.deepEqual(policies.map((p) => p.id).filter((id) => !deciding.has(id)), []);
});

test('AC6: real Cedar stays test-only', T, () => {
  const src = join(ROOT, 'src');
  const hits = readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && readFileSync(join(e.parentPath, e.name), 'utf8').includes('cedar-wasm'))
    .map((e) => join(e.parentPath, e.name));
  assert.deepEqual(hits, []);
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  assert.ok(pkg.devDependencies?.['@cedar-policy/cedar-wasm']);
  assert.equal(pkg.dependencies?.['@cedar-policy/cedar-wasm'], undefined);
});

test('AC7: the schema file sits next to the .cedar files and loadPolicies still loads the same seven files', T, () => {
  assert.ok(existsSync(SCHEMA_PATH), 'src/safety/policy/schema.cedarschema is missing');
  assert.deepEqual(loadPolicies().files.map((f) => f.name),
    ['base.cedar', 'approve.cedar', 'factory.cedar', 'merge.cedar', 'readers.cedar', 'start.cedar', 'writers.cedar']);
});
