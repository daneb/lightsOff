import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerResponse } from 'node:http';
import type { FactoryConfig } from '../core/config.ts';
import type { AgentContract } from '../contracts/contract.ts';
import type { RepoSpec } from '../contracts/schemas.ts';
import { FILE_SLOT, isFileCommand } from '../contracts/test-file.ts';
import type { Driver, Exec } from '../drivers/types.ts';
import { shellLineAllowed } from '../safety/tripwires.ts';
import type { CredentialIssuer, IssuedCredential } from './credential.ts';
import { repoTestEnv, testEnv } from './env.ts';
import { exec, execShell, type ExecOptions, type ExecResult } from './exec.ts';
import { openGateway, type Connection, type Gateway, type GatewayOptions } from './gateway.ts';
import { confine, INNER_PORT, programPaths, SANDBOX_MARK, sandboxReady, type SandboxPolicy } from './sandbox.ts';

type Config = Pick<FactoryConfig, 'sandbox' | 'home'>;
type RunOptions = Omit<ExecOptions, 'env'>;

/** Where the supported package managers download from. `sandbox.installHosts` adds private registries. */
const REGISTRIES = [
  'registry.npmjs.org', 'registry.yarnpkg.com', 'repo.yarnpkg.com', 'npm.jsr.io',
  'index.crates.io', 'static.crates.io', 'crates.io', 'static.rust-lang.org',
  'pypi.org', 'files.pythonhosted.org', 'proxy.golang.org', 'sum.golang.org', 'repo.maven.apache.org', 'repo1.maven.org',
  'github.com', 'codeload.github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com',
];

/** Short on purpose: socket files in a temp folder have a length limit of about 100 characters. Inside a sandbox only its own temp folder is writable. */
const runFolder = () => realpathSync(mkdtempSync(join(process.env[SANDBOX_MARK] ? tmpdir() : '/tmp', 'lo-')));

/** Give the owner full access to every folder under `dir`, so its contents can be deleted. Never follows a symlink out of it. */
function unlockFolders(dir: string): void {
  const st = lstatSync(dir);
  if (!st.isDirectory()) return;
  if ((st.mode & 0o700) !== 0o700) chmodSync(dir, (st.mode & 0o777) | 0o700);
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) unlockFolders(join(dir, e.name));
}

/**
 * Delete a run's folder. Code under test may leave read-only folders in it, which can't be emptied as they are.
 * Never throws: this runs after the command, and an error here would replace its result.
 */
function removeRunFolder(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    try {
      unlockFolders(dir);
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      console.error(`[lightsOff] could not delete the temporary folder ${dir}: ${String(err)}`);
    }
  }
}

const proxyEnv = (port: number): NodeJS.ProcessEnv => {
  const url = `http://127.0.0.1:${port}`;
  return { HTTPS_PROXY: url, https_proxy: url, HTTP_PROXY: url, http_proxy: url, YARN_HTTPS_PROXY: url, YARN_HTTP_PROXY: url, NODE_USE_ENV_PROXY: '1', NO_PROXY: '', no_proxy: '' };
};

/**
 * Home folder for a repo's commands, instead of the user's: package managers keep their downloads here. Installs write
 * it and tests only read it, so code under test can't plant a package for the next run, or for the user.
 */
const repoHome = (home: string, repoId: string) => join(home, 'cache', repoId, 'home');

/** A gateway the sandbox can reach: a local port on macOS, a socket file on Linux. Unsandboxed runs always get a port. */
const gatewayFor = async (dir: string, opts: GatewayOptions, sandboxed = true): Promise<{ gateway: Gateway; port: number; socket?: string }> => {
  const socket = sandboxed && process.platform === 'linux' ? join(dir, 'gw.sock') : undefined;
  const gateway = await openGateway({ ...opts, socket });
  return { gateway, port: socket ? INNER_PORT : gateway.port, socket };
};

export type RepoRun = 'install' | 'check';

/** Asked about every connection a sandbox wants, with the hosts it may reach. Only `true` lets it through. */
export type OnConnect = (c: Connection, hosts: string[]) => boolean;
/** One well-formed `factory-run` call: the command it names, the whole line as the contract sees it, and whether the contract allows it. */
export interface FactoryRunCall { name: 'test' | 'test-file' | 'lint'; line: string; allowed: boolean }

/** The gateway's `onConnect`, telling `onConnect` the gateway's hosts too. */
const reportTo = (onConnect: OnConnect | undefined, hosts: string[]) => onConnect && ((c: Connection) => onConnect(c, hosts));

/**
 * Run one of the repo's own commands in a worktree: `install` may reach package registries, `check` (tests, lint)
 * has no network. Both see only the worktree, the toolchains and the repo's package cache.
 */
export async function runRepoCommand(config: Config, repo: Pick<RepoSpec, 'id' | 'testCommand' | 'installCommand' | 'localNetwork'>, kind: RepoRun, command: string, opts: RunOptions & { shareBuilds?: boolean; onConnect?: OnConnect }): Promise<ExecResult> {
  const { shareBuilds = true, onConnect, ...run } = opts;
  const env = shareBuilds ? repoTestEnv(config.home, repo) : testEnv();
  if (!(await sandboxReady(config))) return execShell(command, { ...run, env });

  const home = repoHome(config.home, repo.id);
  mkdirSync(home, { recursive: true });
  const target = env.CARGO_TARGET_DIR;
  if (target) mkdirSync(target, { recursive: true });
  const dir = runFolder();
  const tmp = join(dir, 'tmp');
  mkdirSync(tmp);
  let opened: Awaited<ReturnType<typeof gatewayFor>> | undefined;
  try {
    const denied = new Set<string>();
    if (kind === 'install') {
      const hosts = [...REGISTRIES, ...config.sandbox.installHosts];
      opened = await gatewayFor(dir, { hosts, onDenied: (t) => denied.add(t), onConnect: reportTo(onConnect, hosts) });
    }
    const policy: SandboxPolicy = {
      level: 'repo', cwd: run.cwd, tmp,
      read: [home, ...gitFolders(run.cwd), ...config.sandbox.readPaths],
      write: [...(kind === 'install' ? [home] : []), ...(target ? [target] : [])],
      gateway: opened && { port: opened.port, socket: opened.socket },
      listParents: /\bbunx?\b/.test(command) || ['bun.lock', 'bun.lockb'].some((f) => existsSync(join(run.cwd, f))),
      localNetwork: kind === 'check' && repo.localNetwork,
    };
    const inside: NodeJS.ProcessEnv = {
      ...env,
      HOME: home, TMPDIR: tmp, [SANDBOX_MARK]: '1',
      RUSTUP_HOME: env.RUSTUP_HOME ?? join(homedir(), '.rustup'),
      GOCACHE: join(tmp, 'go-build'),
      npm_config_update_notifier: 'false',
      ...(opened ? proxyEnv(opened.port) : {}),
    };
    delete inside.CARGO_HOME; // the user's holds a registry login; the repo home has its own
    const { cmd, args } = confine(policy, { cmd: '/bin/sh', args: ['-c', command] }, inside);
    const res = await exec(cmd, args, { ...run, env: inside });
    if (res.code !== 0 && denied.size) res.stderr += `\nlightsOff's sandbox blocked: ${[...denied].join(', ')}. If the install needs a private registry, add its host to sandbox.installHosts in factory.config.json.\n`;
    return res;
  } finally {
    opened?.gateway.close();
    removeRunFolder(dir);
  }
}

/** The worktree's git data in the factory's mirror, read-only: some lint and test scripts run `git ls-files`. */
function gitFolders(cwd: string): string[] {
  try {
    const own = /^gitdir: (.*)$/m.exec(readFileSync(join(cwd, '.git'), 'utf8'))?.[1];
    return own ? [own.replace(/\/worktrees\/[^/]+$/, '')] : [];
  } catch { return []; }
}

// ── Agents ────────────────────────────────────────────────────────────────────────

/** The command agents run the repo's own commands with, on their PATH. */
export const RUNNER = 'factory-run';
const NAMES = { test: 'testCommand', 'test-file': 'testFileCommand', lint: 'lintCommand' } as const;

/**
 * The repo as an agent sees it: its commands by name, through `factory-run`. The factory runs them in the repo sandbox,
 * because an agent's own sandbox has to let its CLI reach the model API and its login.
 */
export function agentRepo(repo: RepoSpec): RepoSpec {
  return {
    ...repo,
    testCommand: repo.testCommand && `${RUNNER} test`,
    testFileCommand: repo.testFileCommand && isFileCommand(repo.testFileCommand) ? `${RUNNER} test-file ${FILE_SLOT}` : undefined,
    lintCommand: repo.lintCommand && `${RUNNER} lint`,
  };
}

const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/** The command `factory-run <argv>` names and the line the contract judges, or undefined for an unknown name or a NUL, CR or LF. */
function factoryRunLine(argv: string[]): { name: FactoryRunCall['name']; args: string[]; line: string } | undefined {
  const [name, ...rest] = argv;
  if (!Object.hasOwn(NAMES, name ?? '') || argv.some((a) => /[\0\r\n]/.test(a))) return undefined;
  const args = rest.map(quote);
  return { name: name as FactoryRunCall['name'], args, line: [RUNNER, name, ...args].join(' ') };
}

/** The repo command behind `factory-run <argv>`, or undefined when the agent's contract doesn't cover it. */
export function brokeredCommand(argv: string[], repo: RepoSpec, contract: Pick<AgentContract, 'shell' | 'shellFileGlobs'>): string | undefined {
  const call = factoryRunLine(argv);
  if (!call) return undefined;
  const { name, args, line } = call;
  const command = repo[NAMES[name]];
  if (!command || !shellLineAllowed(line, contract)) return undefined;
  return command.includes(FILE_SLOT) ? command.replace(FILE_SLOT, () => args[0]) : [command, ...args].join(' ');
}

export interface AgentSandbox {
  exec: Exec;
  env: NodeJS.ProcessEnv;
  close: () => void;
}

/**
 * The sandbox for one agent: its CLI sees the worktree and what the driver declares, and reaches only the driver's hosts.
 * Anything the CLI starts is held the same way, whatever its own permission rules let through.
 * When it brokers the repo's commands, `factory-run` carries the stage `credential`, which the gateway checks with `credentials`.
 */
export async function openAgentSandbox(config: Config, driver: Driver, opts: {
  contract: AgentContract; cwd: string; env: NodeJS.ProcessEnv; repo?: RepoSpec; commandTimeoutMs: number; onDenied?: (target: string) => void;
  credentials?: Pick<CredentialIssuer, 'verify'>; credential?: IssuedCredential;
  onConnect?: OnConnect; onCommand?: (c: FactoryRunCall) => boolean;
}): Promise<AgentSandbox> {
  const commands = opts.repo && opts.contract.shell.length ? opts.repo : undefined;
  const { credentials, credential } = opts;
  if (commands && (!credentials || !credential)) throw new Error('openAgentSandbox: brokering commands needs credentials and a stage credential');
  if (!driver.access && !commands) return { exec, env: opts.env, close: () => {} };
  const wrapped = driver.access ? await sandboxReady(config) : false;

  const dir = runFolder();
  const tmp = join(dir, 'tmp');
  const bin = join(dir, 'bin');
  mkdirSync(tmp);
  mkdirSync(bin);
  const access = driver.access?.(opts.env, tmp);
  const stop = new AbortController();
  const remove = () => removeRunFolder(dir);
  try {
    const handle = async (argv: string[], res: ServerResponse, gone: AbortSignal) => {
      const command = brokeredCommand(argv, commands!, opts.contract);
      const call = factoryRunLine(argv);
      let yes = true;
      try { if (call && opts.onCommand) yes = opts.onCommand({ name: call.name, line: call.line, allowed: command !== undefined }) === true; } catch { yes = false; }
      if (!command) { res.writeHead(403).end(`not in your contract. Run only: ${opts.contract.shell.join(', ')}`); return; }
      if (!yes) { res.writeHead(403).end('refused by the factory\'s policies'); return; }
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      const send = (m: object) => res.write(JSON.stringify(m) + '\n');
      try {
        // An agent's builds stay in its worktree: the shared cache feeds the factory's own gate runs.
        const r = await runRepoCommand(config, commands!, 'check', command, {
          cwd: opts.cwd, shareBuilds: false, timeoutMs: opts.commandTimeoutMs, maxOutputBytes: opts.contract.budgets.maxOutputBytes,
          signal: AbortSignal.any([gone, stop.signal]), onLine: (line, stream) => send(stream === 'stdout' ? { out: line } : { err: line }),
        });
        if (r.timedOut) send({ err: `factory-run: stopped after ${Math.round(opts.commandTimeoutMs / 1000)}s` });
        send({ code: r.code ?? 1 });
      } catch (err) {
        send({ err: `factory-run: ${String((err as Error).message ?? err)}` });
        send({ code: 1 });
      }
      res.end();
    };
    const hosts = wrapped ? [...access!.hosts, ...(config.sandbox.driverHosts[driver.name] ?? [])] : [];
    const { gateway, port, socket } = await gatewayFor(dir, {
      hosts, onConnect: reportTo(opts.onConnect, hosts),
      run: commands && {
        verify: (token, o) => credentials!.verify(token, o),
        stageId: credential!.claims.stageId, credentialId: credential!.credentialId, handle,
      },
      onDenied: opts.onDenied,
      env: opts.env,
    }, wrapped);
    if (commands) {
      const file = join(bin, RUNNER);
      writeFileSync(file, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(import.meta.dirname, 'factory-run.ts'))} ${port} ${credential!.token} "$@"\n`);
      chmodSync(file, 0o700);
    }
    const env: NodeJS.ProcessEnv = { ...opts.env, PATH: `${bin}:${opts.env.PATH ?? ''}`, ...(wrapped ? { ...proxyEnv(port), ...access!.env, TMPDIR: tmp, [SANDBOX_MARK]: '1' } : {}) };
    const policy: SandboxPolicy | undefined = wrapped ? {
      level: 'driver', cwd: opts.cwd, tmp,
      // The factory's own code: factory-run, and a guard a driver may hook into its CLI.
      // A company's TLS-inspecting proxy needs its certificate, which the CLI is already told to load.
      read: [...(opts.env.NODE_EXTRA_CA_CERTS ? [opts.env.NODE_EXTRA_CA_CERTS] : []), bin, join(import.meta.dirname, '..'), join(import.meta.dirname, '..', '..', 'package.json'), ...programPaths(access!.bin, opts.env), ...access!.read, ...config.sandbox.readPaths],
      write: access!.write.filter((p) => existsSync(p)),
      gateway: { port, socket },
    } : undefined;
    return {
      env,
      exec: (cmd, args, o) => {
        if (!policy) return exec(cmd, args, o);
        const c = confine(policy, { cmd, args }, env);
        return exec(c.cmd, c.args, o);
      },
      close: () => { stop.abort(); gateway.close(); remove(); },
    };
  } catch (err) {
    remove();
    throw err;
  }
}
