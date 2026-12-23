import { createServer, type AddressInfo } from 'node:net';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { FactoryConfig } from '../core/config.ts';
import { exec } from './exec.ts';

/**
 * The factory's own OS sandbox, the same for every driver and every repo command: `sandbox-exec` on macOS,
 * `bwrap` on Linux. No driver's own sandbox feature is used or trusted.
 */
export interface SandboxPolicy {
  /** `repo`: code under test and installs. `driver`: an agent CLI, which also needs the login services of the OS. */
  level: 'repo' | 'driver';
  cwd: string;
  /** Private temp folder; the shared one is hidden. */
  tmp: string;
  /** Extra paths, on top of the system's own files and the toolchains. Everything else is hidden. */
  read: string[];
  write: string[];
  /** The only way out of the sandbox: this run's gateway (allow-listing proxy, and the command broker for agents). */
  gateway?: { port: number; socket?: string };
  /** Bun refuses to start unless it can list the folders above it. Shows the names in them, not the files. */
  listParents?: boolean;
  /** The repo opted in to local connections. Linux runs have a private loopback, so there it changes nothing. */
  localNetwork?: boolean;
}

export interface Command { cmd: string; args: string[] }

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
/** Set inside every sandbox, so a factory that runs in one (its own tests) can tell why it can't start another. */
export const SANDBOX_MARK = 'FACTORY_SANDBOXED';
/** The gateway's port inside a Linux sandbox, whose network is private. */
export const INNER_PORT = 3128;

const real = (p: string): string => { try { return realpathSync(p); } catch { return existsSync(dirname(p)) && dirname(p) !== p ? join(real(dirname(p)), basename(p)) : p; } };
const unique = (paths: string[]) => [...new Set(paths.filter(Boolean).flatMap((p) => [p, real(p)]))];

/** Toolchains people install under their home folder. Programs and libraries only: no folder that holds logins. */
const HOME_TOOLCHAINS = [
  '.rustup', '.cargo/bin', '.nvm', '.volta', '.asdf', '.pyenv', '.rbenv', '.bun/bin', '.deno/bin', '.dotnet', '.sdkman/candidates', 'go/bin',
  '.local/share/mise', '.local/share/fnm', '.local/share/pnpm', '.local/share/uv', 'Library/pnpm', 'Library/Python',
  'Library/Application Support/fnm', '.cache/node/corepack',
];

/** What any command needs to start: the toolchains, and the program folders on PATH. */
export function toolchainPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homedir();
  const onPath = (env.PATH ?? '').split(':').filter((p) => p.startsWith('/'));
  return unique([...HOME_TOOLCHAINS.map((p) => join(home, p)), ...(env.RUSTUP_HOME ? [env.RUSTUP_HOME] : []), ...onPath, dirname(dirname(real(process.execPath)))]).filter((p) => existsSync(p) && !`${home}/`.startsWith(p.endsWith('/') ? p : `${p}/`));
}

// ── macOS ─────────────────────────────────────────────────────────────────────────

const sb = (s: string) => `"${s.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
const sbRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('"', '\\"');

/** Readable on every Mac run: the system, not the user's data. */
const MAC_SYSTEM = ['/System', '/usr', '/bin', '/sbin', '/opt', '/Library', '/Applications/Xcode.app', '/private/etc', '/private/var/db', '/private/var/select', '/private/var/run/com.apple.security.cryptexd', '/dev', '/cores'];
/** Data of local services, which Homebrew keeps next to its programs. */
const MAC_HIDDEN = ['/opt/homebrew/var', '/usr/local/var', '/Library/Keychains', '/Library/Application Support'];
/** The system services code under test may talk to. Not the keychain, the clipboard, launchd jobs or other apps. */
const MAC_SERVICES = [
  'com.apple.system.opendirectoryd.libinfo', 'com.apple.system.opendirectoryd.membership', 'com.apple.system.logger', 'com.apple.system.notification_center', 'com.apple.logd', 'com.apple.logd.events',
  'com.apple.diagnosticd', 'com.apple.cfprefsd.daemon', 'com.apple.cfprefsd.agent', 'com.apple.FSEvents', 'com.apple.SystemConfiguration.configd', 'com.apple.trustd', 'com.apple.trustd.agent', 'com.apple.CoreServices.coreservicesd', 'com.apple.espd',
];

export function macProfile(p: SandboxPolicy): string {
  const write = unique([p.cwd, p.tmp, ...p.write]);
  const read = unique([...MAC_SYSTEM, ...toolchainPaths(), ...p.read, ...write]);
  const parents: string[] = [];
  if (p.listParents) for (let d = dirname(real(p.cwd)); d !== '/'; d = dirname(d)) parents.push(d);
  const under = (paths: string[]) => paths.map((x) => `(subpath ${sb(x)})`).join(' ');
  const local = p.localNetwork ? ['(allow network-bind network-inbound (local ip "localhost:*"))', '(allow network-outbound (remote ip "localhost:*"))'] : [];
  return [
    '(version 1)',
    '(allow default)',
    // Files. Names and sizes of a path you already know stay visible: programs stat every parent folder.
    '(deny file-read-data file-read-xattr)',
    `(allow file-read-data file-read-xattr (literal "/") ${under(read)})`,
    `(deny file-read-data file-read-xattr ${under(MAC_HIDDEN)})`,
    // Where `cc` looks up the real compiler. Read-only: the user's own builds trust it.
    '(allow file-read-data (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db$"))',
    ...parents.map((d) => `(allow file-read-data (literal ${sb(d)}))`),
    '(deny file-write*)',
    `(allow file-write* ${under(write)} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))`,
    // The factory runs git here, outside the sandbox, so nothing in here may plant a git folder: its config can name programs.
    ...unique([p.cwd]).map((x) => `(deny file-write* (regex #"^${sbRegex(x)}/(.*/)?\\.[gG][iI][tT](/|$)"))`),
    // Network: nothing, not even DNS, except the gateway. Socket files only inside the folders it may write.
    '(deny network*)',
    `(allow network* (local unix-socket ${under(write)}) (remote unix-socket ${under(write)}))`,
    ...(p.gateway ? [`(allow network-outbound (remote ip "localhost:${p.gateway.port}"))`] : []),
    ...local,
    // Ways to have something outside the sandbox act for you.
    '(deny appleevent-send) (deny lsopen) (deny job-creation) (deny system-privilege)',
    '(deny signal) (allow signal (target same-sandbox))',
    // No reading other processes' memory, open files, task ports or arguments; listing pids stays allowed.
    '(deny process-info*) (allow process-info* (target same-sandbox)) (allow process-info-listpids)',
    '(deny mach-priv-task-port mach-task-name) (allow mach-priv-task-port mach-task-name (target same-sandbox))',
    '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))',
    ...(p.level === 'repo'
      ? ['(deny mach-lookup)', `(allow mach-lookup ${MAC_SERVICES.map((s) => `(global-name ${sb(s)})`).join(' ')})`]
      : ['(deny mach-lookup (global-name "com.apple.pasteboard.1") (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.coreservices.appleevents") (global-name "com.apple.sysmond"))']),
  ].join('\n');
}

// ── Linux ─────────────────────────────────────────────────────────────────────────

/** Where user data, other programs' files and socket files live. Hidden, then what the policy names is put back. */
const LINUX_HIDDEN = ['/home', '/root', '/tmp', '/var/tmp', '/run', '/mnt', '/media', '/srv'];

export function bwrapArgs(p: SandboxPolicy, c: Command, env: NodeJS.ProcessEnv = process.env): string[] {
  const hidden = unique([...LINUX_HIDDEN, homedir()]).filter((d) => existsSync(d));
  const visible = (x: string) => !hidden.some((d) => x === d || x.startsWith(d + '/'));
  const read = unique([...toolchainPaths(env), ...p.read]).filter((x) => !visible(x));
  const git = join(p.cwd, '.git');
  const bridge = p.gateway?.socket;
  const inner = bridge ? [process.execPath, join(import.meta.dirname, 'bridge.ts'), bridge, String(INNER_PORT), c.cmd, ...c.args] : [c.cmd, ...c.args];
  return [
    '--die-with-parent', '--new-session', '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net', '--unshare-cgroup-try', '--cap-drop', 'ALL',
    '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    ...hidden.flatMap((d) => ['--tmpfs', d]),
    ...read.flatMap((d) => ['--ro-bind-try', d, d]),
    ...unique([p.cwd, p.tmp, ...p.write]).flatMap((d) => ['--bind-try', d, d]),
    ...(existsSync(git) ? ['--ro-bind', git, git] : []),
    ...(bridge ? ['--ro-bind', bridge, bridge, '--ro-bind', import.meta.dirname, import.meta.dirname] : []),
    '--chdir', p.cwd, '--', ...inner,
  ];
}

/** The command that runs `c` under the policy on this OS. Call `sandboxReady` first: this doesn't check. */
export function confine(p: SandboxPolicy, c: Command, env?: NodeJS.ProcessEnv): Command {
  return process.platform === 'darwin'
    ? { cmd: SANDBOX_EXEC, args: ['-p', macProfile(p), c.cmd, ...c.args] }
    : { cmd: 'bwrap', args: bwrapArgs(p, c, env) };
}

// ── Availability ──────────────────────────────────────────────────────────────────

export type SandboxState =
  /** `inherited`: this factory itself runs inside a factory sandbox, which macOS doesn't let it nest. */
  | { ok: true; kind: 'sandbox-exec' | 'bwrap' | 'inherited' | 'off'; detail: string }
  | { ok: false; detail: string };

const OFF_HINT = 'To run without one, set `"sandbox": { "mode": "none" }` in factory.config.json: code under test then runs as you, with your files and network.';

/** Tries to do what the sandbox must stop, and prints what worked. */
const SELF_TEST = `
const [port, secret, outside] = process.argv.slice(1);
const fs = require('node:fs');
const got = [];
try { fs.readFileSync(secret); got.push('read a file outside'); } catch {}
try { fs.writeFileSync(outside, 'x'); } catch {} // judged from outside: on Linux it may land in a private copy
const s = require('node:net').connect(Number(port), '127.0.0.1');
const end = () => { console.log('SELFTEST ' + JSON.stringify(got)); process.exit(0); };
s.on('connect', () => { got.push('reached a local listener'); end(); });
s.on('error', end);
setTimeout(end, 5000);
`;

async function selfTest(): Promise<SandboxState> {
  const kind = process.platform === 'darwin' ? 'sandbox-exec' as const : 'bwrap' as const;
  if (process.platform !== 'darwin' && process.platform !== 'linux') return { ok: false, detail: `lightsOff has no sandbox for ${process.platform}, so it won't run repository code or agents. Use macOS, or Linux with bubblewrap. ${OFF_HINT}` };
  const base = mkdtempSync(join(realpathSync(tmpdir()), 'lo-check-'));
  const server = createServer((c) => c.destroy());
  try {
    const cwd = join(base, 'in');
    const tmp = join(base, 'tmp');
    mkdirSync(cwd);
    mkdirSync(tmp);
    writeFileSync(join(base, 'secret'), 'x');
    await new Promise<void>((done, fail) => { server.on('error', fail); server.listen(0, '127.0.0.1', done); });
    const { cmd, args } = confine({ level: 'repo', cwd, tmp, read: [], write: [] }, { cmd: process.execPath, args: ['-e', SELF_TEST, String((server.address() as AddressInfo).port), join(base, 'secret'), join(base, 'written')] });
    const r = await exec(cmd, args, { cwd, timeoutMs: 30_000 });
    const said = /^SELFTEST (.*)$/m.exec(r.stdout)?.[1];
    const broke: string[] | undefined = !said ? undefined : [...JSON.parse(said), ...(existsSync(join(base, 'written')) ? ['wrote a file outside'] : [])];
    if (broke && !broke.length) return { ok: true, kind, detail: `${kind}: a test run inside it could not reach a local listener, or read or write outside its folder` };
    if (broke) return { ok: false, detail: `The ${kind} sandbox doesn't hold on this machine (a test run inside it ${broke.join(', ')}), so the factory won't use it. ${OFF_HINT}` };
    if (kind === 'sandbox-exec' && process.env[SANDBOX_MARK] && /sandbox_apply: Operation not permitted/.test(r.stderr)) return { ok: true, kind: 'inherited', detail: 'already inside a factory sandbox, which also holds everything started here' };
    const why = r.stderr.trim().split('\n').at(-1)?.slice(0, 200) || `exit ${r.code}`;
    const fix = kind === 'bwrap'
      ? 'Install it (`sudo apt install bubblewrap`, `sudo dnf install bubblewrap`). On Ubuntu 24.04 and later, unprivileged user namespaces must also be allowed for it by AppArmor.'
      : 'It ships with macOS at /usr/bin/sandbox-exec.';
    return { ok: false, detail: `The ${kind} sandbox can't start (${why}), so the factory won't run repository code or agents. ${fix} ${OFF_HINT}` };
  } catch (err) {
    return { ok: false, detail: `The sandbox check failed (${String(err).slice(0, 200)}), so the factory won't run repository code or agents. ${OFF_HINT}` };
  } finally {
    server.close();
    rmSync(base, { recursive: true, force: true });
  }
}

let checked: Promise<SandboxState> | undefined;

/** Is there a sandbox, and does it hold? Tested once per process; a failure is tested again, since the user may fix it. */
export async function sandboxState(config: Pick<FactoryConfig, 'sandbox'>): Promise<SandboxState> {
  if (config.sandbox.mode === 'none') return { ok: true, kind: 'off', detail: 'OFF in factory.config.json: code under test and agents run as you, with your files and network' };
  checked ??= selfTest();
  const state = await checked;
  if (!state.ok) checked = undefined;
  return state;
}

/** Whether commands need wrapping here. Throws when there should be a sandbox and there is none: it never falls back. */
export async function sandboxReady(config: Pick<FactoryConfig, 'sandbox'>): Promise<boolean> {
  const state = await sandboxState(config);
  if (!state.ok) throw new Error(state.detail);
  return state.kind === 'sandbox-exec' || state.kind === 'bwrap';
}

/** A program's real folder, so a CLI installed under the home folder can start. */
export function programPaths(bin: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates = bin.includes('/') ? [bin] : (env.PATH ?? '').split(':').filter(Boolean).map((d) => join(d, bin));
  const found = candidates.find((f) => { try { accessSync(f, constants.X_OK); return true; } catch { return false; } });
  if (!found) return [];
  const target = real(found);
  // An npm package's program lives in <package>/bin or at its root and needs the rest of the package.
  const parts = target.split('/node_modules/');
  if (parts.length > 1) return [found, `${parts.slice(0, -1).join('/node_modules/')}/node_modules`];
  return [found, target];
}
