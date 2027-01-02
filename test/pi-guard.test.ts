import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { contractFor } from '../src/contracts/roles.ts';
import type { ShellFacts } from '../src/drivers/claude-code.ts';
import guard, { GUARD_CONFIG, PI_TOOLS, piTools, refusal, visible, type GuardConfig } from '../src/drivers/pi-guard.ts';
import { loadPolicies } from '../src/safety/policy/load.ts';
import { DECOY_DIR } from '../src/sandbox/workspace.ts';

const T = { timeout: 20_000 };
const repo = { id: 'r', name: 'r', location: '/tmp/r', testCommand: 'npm test', testGlobs: ['test/**', '**/*.test.*'], sourceGlobs: ['src/**'] };
const developer = contractFor('developer', { config: DEFAULT_CONFIG, repo });
const reviewer = contractFor('reviewer', { config: DEFAULT_CONFIG, repo });
const auditor = contractFor('auditor', { config: DEFAULT_CONFIG, repo });
const hide = ['read:private/**', 'read:**/secret*'];
const facts: ShellFacts = { runId: 'run_1', stageId: 'st_1', role: 'developer', driver: 'claude-code', looseShell: false, track: 'S', grants: [], policyHash: loadPolicies().hash };
const dev: GuardConfig = { contract: { ...developer, tools: { ...developer.tools, deny: [...developer.tools.deny, ...hide] } }, facts };
const rev: GuardConfig = { contract: { ...reviewer, tools: { ...reviewer.tools, deny: [...reviewer.tools.deny, ...hide] } } };
const aud: GuardConfig = { contract: auditor };

// The repository: a real folder reached through a symlink, next to a folder outside it.
const real = mkdtempSync(join(tmpdir(), 'lightsoff-pi-guard-'));
const outside = mkdtempSync(join(tmpdir(), 'lightsoff-pi-outside-'));
const cwd = join(mkdtempSync(join(tmpdir(), 'lightsoff-pi-link-')), 'repo');
symlinkSync(real, cwd);
writeFileSync(join(outside, 'x'), 'outside');
for (const d of ['.hidden', 'src/sub', 'private', 'src/a.ts-1-', DECOY_DIR]) mkdirSync(join(real, d), { recursive: true });
for (const f of ['.hidden/secret.txt', 'src/a.ts', 'src/with space.ts', 'src/a.test.ts', 'private/secret.txt', 'private/x', 'src/a.ts-1-/secret.txt', join(DECOY_DIR, 'token')]) writeFileSync(join(real, f), 'x');
symlinkSync(outside, join(real, 'out'));
symlinkSync(join(outside, 'x'), join(real, 'out-file'));
symlinkSync(join(real, 'nowhere'), join(real, 'dangling'));
symlinkSync(join(real, 'self'), join(real, 'self'));
symlinkSync(join(real, 'src'), join(real, 'in-link'));
symlinkSync(join(real, 'private'), join(real, 'priv-link'));

const PLAIN = 'Use a plain path relative to the repository.';
const OUT = 'Outside the repository.';
const NO = 'Not in your contract.';
const WRITE_NO = 'Not in your contract. You may change only: ';

test('AC2: GUARD_CONFIG names the environment variable', () => assert.equal(GUARD_CONFIG, 'FACTORY_PI_GUARD'));
test('AC2: PI_TOOLS maps contract tools to Pi tools', () => {
  assert.deepEqual(PI_TOOLS, { read: ['read'], search: ['grep', 'find', 'ls'], edit: ['edit'], write: ['write'], shell: ['bash'] });
});
test('AC2: piTools follows contract.tools.allow for each role', () => {
  assert.deepEqual(piTools(developer), ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash']);
  assert.deepEqual(piTools(reviewer), ['read', 'grep', 'find', 'ls']);
  assert.deepEqual(piTools(auditor), []);
  assert.deepEqual(piTools({ ...reviewer, tools: { allow: ['web-fetch', 'search', 'read'], deny: [] } }), ['grep', 'find', 'ls', 'read']);
});

type Row = [string, GuardConfig, string, unknown, string | undefined, 'is' | 'starts'];
const rows: Row[] = [
  ['reviewer reads an allowed file', rev, 'read', { path: 'src/a.ts' }, undefined, 'is'],
  ['reviewer may not write', rev, 'write', { path: 'src/a.ts' }, 'Not in your contract', 'starts'],
  ['reviewer may not edit', rev, 'edit', { path: 'src/a.ts' }, 'Not in your contract', 'starts'],
  ['reviewer may not run bash', rev, 'bash', { command: 'npm test' }, 'Not in your contract', 'starts'],
  ['auditor may not read', aud, 'read', { path: 'src/a.ts' }, 'Not in your contract', 'starts'],
  ['constructor is unknown', dev, 'constructor', { path: 'src/a.ts' }, 'Not in your contract', 'starts'],
  ['toString is unknown', rev, 'toString', { path: 'src/a.ts' }, 'Not in your contract', 'starts'],
  ['__proto__ is unknown', aud, '__proto__', { path: 'src/a.ts' }, 'Not in your contract', 'starts'],
  ['nope is unknown', dev, 'nope', {}, 'Not in your contract', 'starts'],
  ['grep without path means .', rev, 'grep', { pattern: 'x' }, undefined, 'is'],
  ['find without path means .', rev, 'find', { pattern: '*' }, undefined, 'is'],
  ['ls of a folder', rev, 'ls', { path: 'src' }, undefined, 'is'],
  ['read without path', rev, 'read', {}, PLAIN, 'is'],
  ['write without path', dev, 'write', { content: 'x' }, PLAIN, 'is'],
  ['numeric path', rev, 'read', { path: 42 }, PLAIN, 'is'],
  ['null path', rev, 'grep', { path: null }, PLAIN, 'is'],
  ['object path', dev, 'edit', { path: { p: 'src/a.ts' } }, PLAIN, 'is'],
  ['tilde path', rev, 'read', { path: '~/x' }, PLAIN, 'is'],
  ['at path', rev, 'read', { path: '@src/a.ts' }, PLAIN, 'is'],
  ['file: path', rev, 'read', { path: 'file:src/a.ts' }, PLAIN, 'is'],
  ['FILE: path', rev, 'ls', { path: 'FILE:src/a.ts' }, PLAIN, 'is'],
  ['File: path', dev, 'write', { path: 'File:x' }, PLAIN, 'is'],
  ['NUL in path', rev, 'read', { path: 'src/a\0.ts' }, PLAIN, 'is'],
  ['no-break space in path', rev, 'read', { path: 'src/with space.ts' }, PLAIN, 'is'],
  ['thin space in path', rev, 'find', { path: 'src ' }, PLAIN, 'is'],
  ['ideographic space in path', dev, 'write', { path: 'src/　.ts' }, PLAIN, 'is'],
  ['plain space in path', rev, 'read', { path: 'src/with space.ts' }, undefined, 'is'],
  ['absolute path inside', rev, 'read', { path: join(cwd, 'src/a.ts') }, undefined, 'is'],
  ['real absolute path inside', rev, 'read', { path: join(real, 'src/a.ts') }, undefined, 'is'],
  ['parent path', rev, 'read', { path: '../x' }, OUT, 'is'],
  ['absolute path outside', rev, 'read', { path: join(outside, 'x') }, OUT, 'is'],
  ['symlinked folder outside', rev, 'ls', { path: 'out' }, OUT, 'is'],
  ['symlinked file outside', rev, 'read', { path: 'out-file' }, OUT, 'is'],
  ['dangling symlink', dev, 'write', { path: 'dangling' }, OUT, 'is'],
  ['self symlink', dev, 'write', { path: 'self' }, OUT, 'is'],
  ['symlink inside', rev, 'read', { path: 'in-link/a.ts' }, undefined, 'is'],
  ['developer writes in fs.write', dev, 'write', { path: 'src/b.ts' }, undefined, 'is'],
  ['developer edits in fs.write', dev, 'edit', { path: 'src/a.ts' }, undefined, 'is'],
  ['developer writes a new file in new folders', dev, 'write', { path: 'src/new/deep/c.ts' }, undefined, 'is'],
  ['developer writes through an inside symlink', dev, 'write', { path: 'in-link/d.ts' }, undefined, 'is'],
  ['developer writes outside fs.write', dev, 'write', { path: 'docs/x.md' }, WRITE_NO, 'starts'],
  ['developer writes a write: denied path', dev, 'write', { path: 'src/a.test.ts' }, WRITE_NO, 'starts'],
  ['developer edits a write: denied path', dev, 'edit', { path: 'src/a.test.ts' }, WRITE_NO, 'starts'],
  ['read of a denied folder itself', rev, 'read', { path: 'private' }, NO, 'is'],
  ['read of a denied file', rev, 'read', { path: 'private/x' }, NO, 'is'],
  ['grep in a denied folder', rev, 'grep', { path: 'private' }, NO, 'is'],
  ['find in a denied folder', rev, 'find', { path: 'private/' }, NO, 'is'],
  ['ls of a denied folder', dev, 'ls', { path: 'private' }, NO, 'is'],
  ['symlink to a denied folder', rev, 'ls', { path: 'priv-link' }, NO, 'is'],
  ['file through a symlink to a denied folder', rev, 'read', { path: 'priv-link/secret.txt' }, NO, 'is'],
  ['denied file in a dot folder', rev, 'read', { path: '.hidden/secret.txt' }, NO, 'is'],
  ['missing file, which Pi would look for under other names', rev, 'read', { path: "src/it's.ts" }, 'No such file.', 'is'],
  ['decoy file', rev, 'read', { path: join(DECOY_DIR, 'token') }, NO, 'is'],
  ['edit of a read: denied file', dev, 'edit', { path: 'private/x' }, NO, 'starts'],
];
for (const [name, config, tool, input, want, how] of rows) {
  test(`AC1/AC4-7: ${name}`, T, () => {
    const got = refusal(tool, input, config, cwd);
    if (how === 'is') assert.equal(got, want);
    else assert.ok(typeof got === 'string' && got.startsWith(want!), String(got));
  });
}

test('AC3: bash with an allowed command and the right facts runs', T, () => {
  assert.equal(refusal('bash', { command: 'npm test' }, dev, cwd), undefined);
});
test('AC3: bash with a wrong policyHash is refused with the guard\'s reason', T, () => {
  const got = refusal('bash', { command: 'npm test' }, { ...dev, facts: { ...facts, policyHash: 'f'.repeat(64) } }, cwd);
  assert.match(got ?? '', /not the ones this run started with/);
});
test('AC3: bash outside contract.shell is refused with the shell guard\'s stderr', T, () => {
  const got = refusal('bash', { command: 'npm test -- --x' }, dev, cwd) ?? '';
  assert.ok(got.startsWith('Not in your contract. Run only: '), got);
});

test('AC8: visible drops hidden and outside lines of find', T, () => {
  const text = `src/\nsrc/a.ts\nprivate/\nprivate/secret.txt\nout/\nout-file\n${DECOY_DIR}/\n[10 matches limit reached]\n\nin-link/`;
  assert.equal(visible('find', text, '.', rev, cwd), 'src/\nsrc/a.ts\n[10 matches limit reached]\n\nin-link/');
});
test('AC8: visible resolves ls lines relative to base', T, () => {
  assert.equal(visible('ls', 'a.ts\nsub/\na.ts-1-/', 'src', rev, cwd), 'a.ts\nsub/\na.ts-1-/');
  assert.equal(visible('ls', 'secret.txt\nx', 'private', rev, cwd), '');
  assert.equal(visible('ls', 'private/\nsrc/\nout/', cwd, rev, cwd), 'src/');
});
test('AC9: visible drops grep lines of hidden files, considering every split', T, () => {
  const long = `src/a.ts:1: ${'x'.repeat(300)} 2027-01-02 done`;
  const ups = `src/a.ts:2: ${'../'.repeat(40)}2027-01-02`;
  const text = ['src/a.ts:1: hello', 'private/secret.txt:2: pw', '.hidden/secret.txt:1: pw', 'src/a.ts-1-/secret.txt:4: key', 'src/a.ts-2- around', long, ups, 'out-file:1: x', '[10 matches limit reached]', ''].join('\n');
  assert.equal(visible('grep', text, '.', rev, cwd), ['src/a.ts:1: hello', 'src/a.ts-2- around', long, ups, '[10 matches limit reached]', ''].join('\n'));
});
test('AC9: grep paths are relative to the folder of a file base', T, () => {
  assert.equal(visible('grep', 'a.ts:1: text', 'src/a.ts', rev, cwd), 'a.ts:1: text');
  assert.equal(visible('grep', 'secret.txt:1: pw', 'private/secret.txt', rev, cwd), '');
});

const fakeSdk = (calls: unknown[][]) => Object.fromEntries(['Read', 'Grep', 'Find', 'Ls', 'Edit', 'Write', 'Bash'].map((n) => [`create${n}ToolDefinition`, (dir: string) => ({
  name: n.toLowerCase(), label: n, parameters: { dir }, execute: async (...args: unknown[]) => { calls.push([n.toLowerCase(), ...args]); return { content: [{ type: 'text', text: 'package.json\n../' }], details: { n } }; },
})]));
const load = async (config: GuardConfig | string | undefined) => {
  const calls: unknown[][] = []; const tools: Record<string, { executionMode?: string; label?: string; parameters?: unknown; execute: (...a: unknown[]) => Promise<unknown> }> = {};
  if (config === undefined) delete process.env[GUARD_CONFIG];
  else process.env[GUARD_CONFIG] = typeof config === 'string' ? config : JSON.stringify(config);
  try { await guard({ registerTool: (d: { name: string }) => { assert.ok(!tools[d.name]); tools[d.name] = d as never; } } as never, undefined, fakeSdk(calls) as never); }
  finally { delete process.env[GUARD_CONFIG]; }
  return { calls, tools };
};

test('AC10: guard registers exactly the allowed tools', T, async () => {
  assert.deepEqual(Object.keys((await load(dev)).tools).sort(), ['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write']);
  assert.deepEqual(Object.keys((await load(rev)).tools).sort(), ['find', 'grep', 'ls', 'read']);
  assert.deepEqual(Object.keys((await load(aud)).tools), []);
});
test('AC10: guard rejects without settings or with bad JSON', T, async () => {
  await assert.rejects(load(undefined));
  await assert.rejects(load('not json {'));
});
test('AC11: definitions keep Pi\'s properties and run sequentially', T, async () => {
  const { tools } = await load(rev);
  assert.equal(tools.read.label, 'Read');
  assert.deepEqual(tools.read.parameters, { dir: process.cwd() });
  assert.equal(tools.read.executionMode, 'sequential');
});
test('AC11: a refused call throws and never reaches Pi', T, async () => {
  const { calls, tools } = await load(dev);
  await assert.rejects(tools.write.execute('id1', { path: 'package.json', content: 'x' }), (e: Error) => e instanceof Error && e.message.startsWith(WRITE_NO));
  assert.deepEqual(calls, []);
});
test('AC11: an allowed call passes its arguments and returns Pi\'s result unchanged', T, async () => {
  const { calls, tools } = await load(dev);
  const got = await tools.read.execute('id2', { path: 'package.json' }, 'more', 3);
  assert.deepEqual(calls, [['read', 'id2', { path: 'package.json' }, 'more', 3]]);
  assert.deepEqual(got, { content: [{ type: 'text', text: 'package.json\n../' }], details: { n: 'Read' } });
});
test('AC11: search results keep only content, filtered by visible', T, async () => {
  const { tools } = await load(rev);
  assert.deepEqual(await tools.find.execute('id3', { pattern: '*' }), { content: [{ type: 'text', text: 'package.json' }] });
});
