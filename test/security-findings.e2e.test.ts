import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DEFAULT_CONFIG, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { Factory } from '../src/agents/orchestrator.ts';
import { runStream } from '../src/agents/pipeline.ts';
import { MockDriver } from '../src/drivers/mock.ts';
import type { DriverRequest, DriverResult } from '../src/drivers/types.ts';

const ROOT = join(import.meta.dirname, '..');
const T = { timeout: 120_000 };
const REQUEST = 'Add a slugify(text) function so consumers stop re-implementing URL slugs.\n\n- Given "Hello World" when slugify is called then it returns "hello-world"\n\nNon-goals: transliteration. Constraint: no new dependencies.';
const ISSUE = { repo: 'acme/textkit', number: 12, url: 'https://github.com/acme/textkit/issues/12', authorAssociation: 'MEMBER', injection: [] };
const GITHUB = 'https://github.com/acme/textkit.git';
const URL1 = 'https://github.com/acme/textkit/pull/7';
// Built from parts so this file holds no quoted plain-HTTP URL.
const COMMENT = `// docs: "${['http', '://', 'example.org/slug-docs'].join('')}"\n`;

type Severity = 'info' | 'low' | 'medium' | 'high' | 'critical';
type Finding = { severity: Severity; message: string; remediation: string };
const findings = (...sev: Severity[]): Finding[] => sev.map((severity, i) => ({ severity, message: `agent finding ${i + 1} (${severity})`, remediation: 'fix it' }));

// A stand-in for `gh`, first on PATH: logs calls, answers `pr create` and `pr checks`, prints `[]` otherwise (so merges go through).
const bin = mkdtempSync(join(tmpdir(), 'lightsoff-secgh-'));
writeFileSync(join(bin, 'gh'), `#!/bin/sh
echo "$1 $2" >> "${bin}/calls"
case "$1 $2" in
  "pr create") echo "${URL1}" ;;
  "pr checks") echo '[{"name":"test","bucket":"pass"}]' ;;
  *) echo '[]' ;;
esac
`);
chmodSync(join(bin, 'gh'), 0o755);
process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;

class SecurityDriver extends MockDriver {
  readonly o: { comment: boolean; findings: Finding[] };
  constructor(o: { comment: boolean; findings: Finding[] }) { super(0); this.o = o; }
  override async run(req: DriverRequest): Promise<DriverResult> {
    const out = await super.run(req);
    const role = req.contract.role;
    if (role === 'developer' && this.o.comment) appendFileSync(join(req.cwd, 'src/slugify.js'), COMMENT);
    if (role !== 'security') return out;
    const output = { ...(out.output as object), verdict: 'pass', findings: structuredClone(this.o.findings) };
    return { ...out, output, rawText: JSON.stringify(output) };
  }
}

async function setup(o: { comment: boolean; findings: Finding[] }) {
  writeFileSync(join(bin, 'calls'), '');
  const base = mkdtempSync(join(tmpdir(), 'lightsoff-sec-')), repo = join(base, 'textkit'), home = join(base, '.factory');
  execFileSync('bash', [join(ROOT, 'scripts/make-demo-repo.sh'), repo], { stdio: 'ignore' });
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home });
  config.drivers.default = 'manifest';
  const factory = new Factory(createDeps(config, { mock: new SecurityDriver(o) }));
  factory.deps.online = async () => true;
  factory.boot();
  factory.startSetup();
  for (const a of ['Use the mock driver please, I am already logged in', repo, 'Stay local only, no push and no pr', 'defaults are fine']) await factory.setupAnswer(a);
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = `url.${repo}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = GITHUB;
  const m = factory.manifest()!;
  factory.manifest = () => ({ ...m, repos: m.repos.map((r) => ({ ...r, location: GITHUB })), permissions: { ...m.permissions, push: true, openPr: 'draft' } });
  const workId = await factory.submitWork({ title: 'slugify', request: REQUEST, mode: 'request', issue: ISSUE });
  await factory.idle(60_000);
  const runId = factory.projector.state.works[workId].runIds.at(-1)!;
  const events = (type: string) => factory.deps.ledger.stream(runStream(runId)).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);
  const scanned = events('security.scan').flatMap((p) => p.findings as { severity: string; message: string }[]);
  const d = events('integration.merge-decision')[0] as { auto: boolean; reasons: string[]; facts: { securityFindings: number } };
  assert.ok(d, 'the run reaches the merge decision');
  return { events, scanned, d, merged: events('integration.merged').length };
}

type Result = Awaited<ReturnType<typeof setup>>;
const AGENT_B = findings('info', 'low', 'medium');
let a: Promise<Result> | undefined, b: Promise<Result> | undefined, c: Promise<Result> | undefined, d4: Promise<Result> | undefined;
const runA = () => (a ??= setup({ comment: false, findings: findings('info', 'info') }));
const runB = () => (b ??= setup({ comment: true, findings: AGENT_B }));
const runC = () => (c ??= setup({ comment: true, findings: [] }));
const runD = () => (d4 ??= setup({ comment: false, findings: findings('info', 'info', 'medium', 'low') }));

test('AC1: info-only agent findings and no scanner findings count 0 and the run auto-merges', T, async () => {
  const r = await runA();
  assert.equal(r.d.facts.securityFindings, 0);
  assert.equal(r.d.auto, true);
  assert.ok(!r.d.reasons.some((s) => /security finding\(s\)/.test(s)), r.d.reasons.join('; '));
  assert.equal(r.scanned.length, 0);
  assert.equal(r.merged, 1);
});
test('AC2: one scanner finding plus two non-info agent findings count 3 and block the merge', T, async () => {
  const r = await runB();
  assert.deepEqual(r.scanned.map((f) => f.severity), ['low']);
  assert.equal(r.d.facts.securityFindings, 3);
  assert.equal(r.d.auto, false);
  assert.deepEqual(r.d.reasons, ['3 security finding(s)']);
  assert.equal(r.merged, 0);
});
test('AC3: a scanner finding alone counts 1 when the agent reports nothing', T, async () => {
  const r = await runC();
  assert.equal(r.d.facts.securityFindings, 1);
  assert.ok(r.d.reasons.includes('1 security finding(s)'), r.d.reasons.join('; '));
});
test('AC4: non-info agent findings mixed with info ones count 2 without scanner findings', T, async () => {
  const r = await runD();
  assert.equal(r.scanned.length, 0);
  assert.equal(r.d.facts.securityFindings, 2);
  assert.equal(r.d.auto, false);
  assert.ok(r.d.reasons.includes('2 security finding(s)'), r.d.reasons.join('; '));
});
test('AC5: the ledger keeps every security-agent finding, info included, unchanged', T, async () => {
  const r = await runB();
  const outs = r.events('agent.output').filter((p) => p.role === 'security');
  assert.equal(outs.length, 1);
  assert.deepEqual((outs[0].output as { findings: Finding[] }).findings, AGENT_B);
});
test('AC5: security.scan events hold arrays with the one low Plain-HTTP URL finding', T, async () => {
  const r = await runB();
  const scans = r.events('security.scan');
  assert.ok(scans.length > 0 && scans.every((p) => Array.isArray(p.findings)));
  assert.deepEqual(r.scanned.map((f) => [f.severity, f.message]), [['low', 'Plain-HTTP URL']]);
});
test('AC5: the count equals agent findings plus scanner findings minus info agent findings', T, async () => {
  const r = await runB();
  assert.equal(r.d.facts.securityFindings, AGENT_B.length + r.scanned.length - 1);
});
