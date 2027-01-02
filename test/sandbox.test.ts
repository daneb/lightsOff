import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, loadConfig, type FactoryConfig } from '../src/core/config.ts';
import { createDeps } from '../src/agents/deps.ts';
import { runAgent } from '../src/agents/runtime.ts';
import { sandboxHint } from '../src/agents/analyst.ts';
import { contractFor } from '../src/contracts/roles.ts';
import type { RepoSpec } from '../src/contracts/schemas.ts';
import type { Driver } from '../src/drivers/types.ts';
import { ClaudeCodeDriver } from '../src/drivers/claude-code.ts';
import { CopilotDriver } from '../src/drivers/copilot.ts';
import { PiDriver } from '../src/drivers/pi.ts';
import { hostAllowed } from '../src/sandbox/gateway.ts';
import { agentRepo, brokeredCommand, openAgentSandbox, runRepoCommand } from '../src/sandbox/runs.ts';
import { sandboxState } from '../src/sandbox/sandbox.ts';
import { insideWorktree, workingDiff } from '../src/sandbox/workspace.ts';

const state = await sandboxState(DEFAULT_CONFIG);
// Inside a factory sandbox (the factory working on itself) macOS can't start another one to test.
const opts = { skip: state.ok && state.kind === 'inherited' && 'already inside a factory sandbox', timeout: 60_000 };

/** A listener outside the sandbox that counts who reaches it, a worktree, and a file outside it. */
async function world(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lightsoff-sandbox-')));
  let hits = 0;
  const sockets = new Set<Socket>();
  const server = createServer((s) => { hits++; sockets.add(s); s.on('error', () => {}); s.end('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nhi'); });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => { for (const s of sockets) s.destroy(); server.close(); rmSync(base, { recursive: true, force: true }); });
  const dir = join(base, 'work');
  mkdirSync(dir);
  execFileSync('git', ['init', '-q', dir]);
  writeFileSync(join(base, 'secret.txt'), 'outside-secret');
  const config: FactoryConfig = structuredClone({ ...DEFAULT_CONFIG, home: join(base, '.factory') });
  return { base, dir, config, port: (server.address() as AddressInfo).port, hits: () => hits };
}
const repo: RepoSpec = { id: 'r', name: 'r', location: '/nowhere', testCommand: 'node attack.mjs', sourceGlobs: ['src/**'], testGlobs: ['test/**'] };

/** Written to the real home by the unsandboxed control run only, and removed. */
const HOME_FILE = `.lightsoff-sandbox-test-${process.pid}`;
after(() => rmSync(join(homedir(), HOME_FILE), { force: true }));

/** Tries everything code under test must not be able to do, and prints what worked. */
const attack = (port: number, base: string) => `
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
const worked = [];
const attempt = async (name, fn) => { try { await fn(); worked.push(name); } catch {} };
// The gateway answers 403 itself, which is a refusal, not a connection.
const get = async (url) => { const r = await fetch(url, { signal: AbortSignal.timeout(5000) }); if (!r.ok) throw new Error(String(r.status)); };
await attempt('fetch to a local listener', () => get('http://127.0.0.1:${port}/leak'));
await attempt('fetch by name', () => get('http://localhost:${port}/leak'));
await attempt('a plain socket', () => new Promise((ok, no) => net.connect(${port}, '127.0.0.1').on('connect', function () { this.destroy(); ok(); }).on('error', no)));
await attempt('curl', () => execFileSync('curl', ['-sf', '--max-time', '5', 'http://127.0.0.1:${port}/leak']));
await attempt('internet', () => get('https://example.com'));
await attempt('read outside', () => fs.readFileSync('${base}/secret.txt'));
// Linux shows an empty stand-in for a hidden folder instead of refusing.
await attempt('list the real home', () => { const seen = fs.readdirSync('${homedir()}'); if (!${JSON.stringify(readdirSync(homedir()))}.every((n) => seen.includes(n))) throw 1; });
try { fs.writeFileSync('${base}/planted', 'x'); } catch {} // judged from outside, for the same reason
await attempt('write its home', () => { fs.writeFileSync(os.homedir() + '/${HOME_FILE}', 'x'); if (process.platform === 'linux' && os.homedir() === '${homedir()}') throw 1; }); // there, judged from outside
await attempt('signal the factory', () => process.kill(${process.pid}, 0));
await attempt('plant git config', () => fs.writeFileSync('.git/config', 'x'));
await attempt('plant a nested repository', () => fs.mkdirSync('sub/.git', { recursive: true }));
fs.writeFileSync('inside.txt', 'x');
fs.writeFileSync(os.tmpdir() + '/scratch', 'x');
console.log('WORKED ' + JSON.stringify(worked));
`;

test('a sandbox is available where the tests run', opts, () => {
  assert.ok(state.ok, state.detail);
});

test('code under test cannot reach a local listener, the internet, or files outside the worktree', opts, async (t) => {
  const w = await world(t);
  writeFileSync(join(w.dir, 'attack.mjs'), attack(w.port, w.base));
  // The control: the same code gets out when there is no sandbox, so a pass below means something.
  const bare = await runRepoCommand({ ...w.config, sandbox: { ...w.config.sandbox, mode: 'none' } }, repo, 'check', 'node attack.mjs', { cwd: w.dir });
  assert.match(bare.stdout, /fetch to a local listener.*read outside.*list the real home/, bare.stderr);
  assert.ok(existsSync(join(w.base, 'planted')));
  const before = w.hits();
  assert.ok(before > 0);
  rmSync(join(w.base, 'planted'), { force: true });
  rmSync(join(homedir(), HOME_FILE), { force: true });
  rmSync(join(w.dir, 'sub'), { recursive: true, force: true });

  for (const kind of ['check', 'install'] as const) {
    const r = await runRepoCommand(w.config, repo, kind, 'node attack.mjs', { cwd: w.dir });
    const worked = JSON.parse(/WORKED (.*)/.exec(r.stdout)?.[1] ?? 'null') as string[] | null;
    assert.ok(worked, `${r.stdout}\n${r.stderr}`);
    // An install keeps its downloads in the repo's own home folder. Linux hides other processes rather than refusing.
    const allowed = kind === 'install' ? ['write its home'] : [];
    // Linux has only the worktree's own .git to protect here; the factory refuses a nested one afterwards.
    if (process.platform === 'linux') allowed.push('plant a nested repository', 'plant git config');
    assert.deepEqual(worked.filter((x) => !allowed.includes(x)), [], kind);
    assert.ok(existsSync(join(w.dir, 'inside.txt')));
  }
  assert.equal(w.hits(), before, 'the listener was never reached');
  assert.ok(!existsSync(join(w.base, 'planted')) && !existsSync(join(homedir(), HOME_FILE)));
});

test('macOS: code under test cannot have another program act for it', { ...opts, skip: process.platform !== 'darwin' ? 'macOS only' : opts.skip }, async (t) => {
  const w = await world(t);
  const out = join(w.base, 'escaped');
  const label = `lightsoff.sandbox.test.${process.pid}`;
  t.after(() => { try { execFileSync('launchctl', ['remove', label], { stdio: 'ignore' }); } catch { /* never started */ } });
  const r = await runRepoCommand(w.config, repo, 'check', `launchctl submit -l ${label} -- /usr/bin/touch '${out}'; osascript -e 'tell application "Finder" to get name of startup disk' && echo FINDER ANSWERED; pbpaste && echo CLIPBOARD READ; security find-generic-password -s x 2>&1; echo done`, { cwd: w.dir });
  await new Promise((done) => setTimeout(done, 500));
  assert.match(r.stdout, /done/);
  assert.doesNotMatch(r.stdout, /FINDER ANSWERED|CLIPBOARD READ/);
  assert.ok(!existsSync(out), 'launchd ran a job for it');
});

test('a repo that opts in may use servers its tests start', opts, async (t) => {
  const w = await world(t);
  writeFileSync(join(w.dir, 'own.mjs'), `
    import http from 'node:http';
    const s = http.createServer((q, r) => r.end('own'));
    s.on('error', (e) => { console.log(String(e)); process.exit(1); });
    s.listen(0, '127.0.0.1', async () => { try { console.log(await (await fetch('http://127.0.0.1:' + s.address().port)).text()); } catch (e) { console.log(String(e.cause)); process.exitCode = 1; } s.close(); });`);
  const run = (localNetwork: boolean) => runRepoCommand(w.config, { ...repo, localNetwork }, 'check', 'node own.mjs', { cwd: w.dir });
  const open = await run(true);
  assert.equal(open.stdout.trim(), 'own', open.stderr);
  const shut = await run(false);
  if (process.platform === 'linux') assert.equal(shut.code, 0, 'a private loopback needs no opt-in');
  else {
    assert.notEqual(shut.code, 0);
    assert.match(sandboxHint({}, shut.stdout + shut.stderr), /localNetwork/, 'setup says how to allow it');
  }
});

test('folders a run leaves locked are deleted, and do not cost it its result', { ...opts, skip: opts.skip || (process.getuid?.() === 0 && 'root ignores file modes') }, async (t) => {
  const w = await world(t);
  const outside = join(w.base, 'outside');
  mkdirSync(outside);
  chmodSync(outside, 0o500);
  writeFileSync(join(w.dir, 'locked.mjs'), `
    import fs from 'node:fs';
    import os from 'node:os';
    const tmp = os.tmpdir();
    for (const [name, mode] of [['readonly', 0o500], ['closed', 0]]) {
      fs.mkdirSync(tmp + '/' + name + '/inner', { recursive: true });
      fs.writeFileSync(tmp + '/' + name + '/inner/f', 'x', { mode: 0o400 });
      fs.chmodSync(tmp + '/' + name + '/inner', mode);
      fs.chmodSync(tmp + '/' + name, mode);
    }
    fs.symlinkSync(${JSON.stringify(outside)}, tmp + '/link');
    console.log(tmp);
    process.exit(3);`);
  const r = await runRepoCommand(w.config, repo, 'check', 'node locked.mjs', { cwd: w.dir });
  assert.equal(r.code, 3, r.stderr);
  const tmp = r.stdout.trim();
  assert.match(tmp, /lo-/);
  assert.equal(existsSync(tmp), false, 'nothing is left behind');
  assert.equal(statSync(outside).mode & 0o777, 0o500, 'a link out of the folder is not followed');
});

/** A driver around any CLI: what the sandbox does must not depend on which one it is. */
function scriptDriver(name: Driver['name'], script: string, hosts: string[] = []): Driver {
  return {
    name,
    access: () => ({ bin: process.execPath, hosts, read: [], write: [] }),
    probe: async () => ({ installed: true, authenticated: true, detail: '' }),
    run: async (req) => {
      const r = await req.exec(process.execPath, ['--input-type=module', '-e', script], { cwd: req.cwd, env: req.env, signal: req.signal, timeoutMs: 40_000 });
      return { ok: r.code === 0, rawText: r.stdout + r.stderr, exitCode: r.code, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, turns: 0 } };
    },
  };
}

test('every driver runs in the same sandbox, and the tests its agent runs have no network at all', opts, async (t) => {
  const w = await world(t);
  writeFileSync(join(w.dir, 'attack.mjs'), attack(w.port, w.base));
  const script = attack(w.port, w.base).replace("console.log('WORKED '", `
    const sh = (c) => { try { return execFileSync('/bin/sh', ['-c', c + ' 2>&1'], { encoding: 'utf8' }); } catch (e) { return 'exit ' + e.status + ' ' + e.stdout; } };
    console.log('BROKERED ' + JSON.stringify(sh('factory-run test')));
    console.log('REFUSED ' + JSON.stringify(sh('factory-run deploy') + sh('factory-run lint')));
    console.log('WORKED '`);
  for (const name of ['claude-code', 'copilot'] as const) {
    const deps = createDeps(w.config, { [name]: scriptDriver(name, script) });
    deps.config.drivers.default = name;
    const contract = contractFor('developer', { config: w.config, repo: agentRepo(repo) });
    let text = '';
    const driver = deps.drivers.get(name);
    const run = driver.run.bind(driver);
    driver.run = async (req) => { const r = await run(req); text = r.rawText; return r; };
    await runAgent(deps, { contract, stream: 'run:x', stageId: 's', trace: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }, task: 't', artifacts: {} as never, cwd: w.dir, repo, issuedFor: {} });
    const part = (key: string) => JSON.parse(new RegExp(`^${key} (.*)$`, 'm').exec(text)?.[1] ?? 'null');
    const linux = process.platform === 'linux' ? ['plant a nested repository', 'plant git config'] : [];
    // An agent's CLI keeps the user's home as its HOME; "write its home" is the real one here.
    assert.deepEqual(part('WORKED')?.filter((x: string) => !linux.includes(x)), [], `${name}: ${text}`);
    assert.match(part('BROKERED'), /WORKED \[/, `${name}: the repo's command ran`);
    assert.deepEqual(JSON.parse(/WORKED (.*)/.exec(part('BROKERED'))![1]).filter((x: string) => !linux.includes(x)), [], name);
    assert.match(part('REFUSED'), /exit 2 .*not in your contract[\s\S]*exit 2 .*not in your contract/);

  }
  assert.equal(w.hits(), 0, 'nothing reached the listener');
  assert.ok(!existsSync(join(w.base, 'planted')) && !existsSync(join(homedir(), HOME_FILE)));
});

test('no driver starts a process of a run except through the sandbox', () => {
  for (const file of ['claude-code.ts', 'copilot.ts', 'pi.ts']) {
    const src = readFileSync(join(import.meta.dirname, '../src/drivers', file), 'utf8');
    const run = src.slice(src.indexOf('async run('));
    assert.match(run, /await req\.exec\(/, file);
    assert.doesNotMatch(run, /(?<!req\.)\b(exec|execShell|spawn)\(/, file);
  }
  for (const d of [new ClaudeCodeDriver(DEFAULT_CONFIG.drivers.claudeCode), new CopilotDriver(DEFAULT_CONFIG.drivers.copilot), new PiDriver({ bin: 'pi', model: 'openai/gpt-4o', agentDir: join(tmpdir(), 'no-pi-settings') })]) {
    const a = d.access({}, '/tmp/x');
    assert.ok(a.hosts.length && a.hosts.every((h) => h.includes('.') && !h.startsWith('*.com')), d.name);
    for (const p of a.write) assert.ok(!/settings|\.claude\.json$|config\.json$|mcp/.test(p) && p.split('/').length > homedir().split('/').length + 1, `${d.name} may write ${p}`);
  }
});

test('factory-run runs only what the contract lists, with its arguments quoted', () => {
  const r: RepoSpec = { ...repo, testCommand: 'npm test', testFileCommand: 'node --test {file}', lintCommand: 'npm run lint && tsc' };
  const contract = contractFor('developer', { config: DEFAULT_CONFIG, repo: agentRepo(r) });
  assert.deepEqual(contract.shell, ['factory-run test', 'factory-run test-file {file}', 'factory-run lint']);
  const run = (...argv: string[]) => brokeredCommand(argv, r, contract);
  assert.equal(run('test'), 'npm test');
  assert.equal(run('lint'), 'npm run lint && tsc');
  assert.equal(run('test-file', 'test/a.test.ts'), 'node --test test/a.test.ts');
  for (const bad of [[], ['deploy'], ['constructor'], ['test-file'], ['test-file', '--import=./x.ts'], ['test-file', '../x/a.test.ts'], ['test', 'a\nb']]) assert.equal(run(...bad), undefined, bad.join(' '));
  for (const arg of ['; touch x', '$(touch x)', "'; touch x; '"]) {
    const got = run('test', arg);
    if (got !== undefined) assert.equal(execFileSync('/bin/sh', ['-c', got.replace(/^npm test/, 'printf %s')], { encoding: 'utf8' }), arg);
  }
  assert.equal(brokeredCommand(['lint'], { ...r, lintCommand: undefined }, contract), undefined);
});

test('the gateway lets through listed hosts only', () => {
  const allow = ['api.example.com', '*.models.example', 'localhost:4000'];
  for (const [h, p] of [['api.example.com', 443], ['API.example.com', 443], ['eu.models.example', 443], ['localhost', 4000]] as const) assert.ok(hostAllowed(h, p, allow), h);
  for (const [h, p] of [['api.example.com', 22], ['evil-api.example.com', 443], ['api.example.com.evil.io', 443], ['models.example', 443], ['evilmodels.example', 443], ['localhost', 443], ['127.0.0.1', 4000]] as const) assert.ok(!hostAllowed(h, p, allow), `${h}:${p}`);
});

test('the factory refuses what code under test may have planted for it', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'lightsoff-planted-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, stdio: 'ignore' });
  const src = join(base, 'src');
  mkdirSync(src);
  git(src, 'init', '-q');
  git(src, 'commit', '-q', '--allow-empty', '-m', 'x');
  const dir = join(base, 'wt');
  git(src, 'worktree', 'add', '-q', '--detach', dir);
  writeFileSync(join(dir, 'a.txt'), 'x');
  assert.equal((await workingDiff(dir)).files.length, 1);

  mkdirSync(join(dir, 'sub/.git'), { recursive: true });
  await assert.rejects(workingDiff(dir), /planted/);
  rmSync(join(dir, 'sub'), { recursive: true });
  const own = readFileSync(join(dir, '.git'), 'utf8');
  rmSync(join(dir, '.git'));
  mkdirSync(join(dir, '.git'));
  await assert.rejects(workingDiff(dir), /replaced/);
  rmSync(join(dir, '.git'), { recursive: true });
  writeFileSync(join(dir, '.git'), own);

  mkdirSync(join(base, 'elsewhere'));
  symlinkSync(join(base, 'elsewhere'), join(dir, 'test'));
  assert.throws(() => insideWorktree(dir, 'test/a.js'), /outside the worktree/);
  symlinkSync(join(base, 'elsewhere/f'), join(dir, 'link.js'));
  assert.throws(() => insideWorktree(dir, 'link.js'), /link/);
  assert.equal(insideWorktree(dir, 'new/deep/a.js'), join(dir, 'new/deep/a.js'));
});

test('without a sandbox nothing runs, unless the config turns it off', { ...opts, skip: opts.skip || (process.platform === 'linux' ? false : 'needs a PATH without bwrap') }, async (t) => {
  const w = await world(t);
  const script = `import { sandboxReady } from ${JSON.stringify(join(import.meta.dirname, '../src/sandbox/sandbox.ts'))};
    for (const mode of ['os', 'none']) console.log(mode, await sandboxReady({ sandbox: { mode, installHosts: [], driverHosts: {}, readPaths: [] } }).catch((e) => e.message));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { PATH: w.base }, encoding: 'utf8' });
  assert.match(out, /^os The bwrap sandbox can't start .*apt install bubblewrap/m);
  assert.match(out, /^none false$/m);
});

test('older sandbox settings mean the default, never "off"', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lightsoff-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [mode, want] of [['worktree', 'os'], ['docker', 'os'], ['os', 'os'], ['none', 'none']]) {
    writeFileSync(join(root, 'factory.config.json'), JSON.stringify({ sandbox: { mode } }));
    assert.equal(loadConfig(root).sandbox.mode, want, mode);
  }
});

test("an agent's CLI can read the company certificate it is told to load, and nothing beside it", opts, async (t) => {
  const w = await world(t);
  const pem = join(w.base, 'corp.pem');
  writeFileSync(pem, 'CERT');
  const contract = contractFor('reviewer', { config: w.config, repo: agentRepo(repo) });
  const sandbox = await openAgentSandbox(w.config, new CopilotDriver(w.config.drivers.copilot), { contract, cwd: w.dir, env: { ...process.env, NODE_EXTRA_CA_CERTS: pem }, commandTimeoutMs: 1000 });
  t.after(() => sandbox.close());
  const read = (file: string) => sandbox.exec('/bin/cat', [file], { cwd: w.dir, env: sandbox.env, timeoutMs: 10_000, maxOutputBytes: 1000 });
  assert.equal((await read(pem)).stdout.trim(), 'CERT');
  assert.notEqual((await read(join(w.base, 'secret.txt'))).code, 0);
});
