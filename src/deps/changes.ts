/** File text by repo-relative path. */
export type Manifests = Record<string, string>;

export interface DependencyChange {
  name: string;
  /** The exact version when a lockfile gives it, otherwise ''. */
  version: string;
  /** Named in a package.json, rather than brought in by another package. */
  direct: boolean;
  /** Where the package comes from, only when that is not https://registry.npmjs.org/. Absent otherwise. */
  resolved?: string;
}

interface Entry {
  name: string;
  version: string;
  resolved?: string;
}

const DEFAULT_REGISTRY = 'https://registry.npmjs.org/';
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const SKIPPED_PROTOCOLS = ['file:', 'link:', 'workspace:', 'portal:', 'catalog:'];
const SOURCE_PREFIXES = ['git+', 'git@', 'git:', 'github:', 'gitlab:', 'bitbucket:', 'http:', 'https:'];
const OWNER_REPO = /^[^@\s/:#]+\/[^\s/:#]+(#.*)?$/;

function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function makeEntry(name: string, version: string, resolved?: string): Entry {
  const entry: Entry = { name, version };
  if (resolved && !resolved.startsWith(DEFAULT_REGISTRY)) entry.resolved = resolved;
  return entry;
}

function parseObject(path: string, text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new Error(`${path}: invalid JSON (${(err as Error).message})`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${path}: expected a JSON object`);
  }
  return value as Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function packageJsonEntry(name: string, spec: string): Entry | undefined {
  if (SKIPPED_PROTOCOLS.some((p) => spec.startsWith(p))) return undefined;
  if (spec.startsWith('npm:')) {
    const target = spec.slice('npm:'.length);
    const at = target.indexOf('@', 1);
    return makeEntry(at > 0 ? target.slice(0, at) : target, '');
  }
  if (SOURCE_PREFIXES.some((p) => spec.startsWith(p)) || OWNER_REPO.test(spec)) {
    return makeEntry(name, '', spec);
  }
  return makeEntry(name, '');
}

function readPackageJson(path: string, text: string): Entry[] {
  const pkg = parseObject(path, text);
  const entries: Entry[] = [];
  for (const field of DEP_FIELDS) {
    const deps = pkg[field];
    if (!isRecord(deps)) continue;
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec !== 'string') continue;
      const entry = packageJsonEntry(name, spec);
      if (entry) entries.push(entry);
    }
  }
  return entries;
}

function readPackageLock(path: string, text: string): Entry[] {
  const packages = parseObject(path, text).packages;
  if (!isRecord(packages)) return [];
  const entries: Entry[] = [];
  for (const [key, info] of Object.entries(packages)) {
    const marker = key.lastIndexOf('node_modules/');
    if (marker < 0 || !isRecord(info) || info.link === true) continue;
    if (typeof info.version !== 'string' || !info.version) continue;
    const resolved = typeof info.resolved === 'string' ? info.resolved : undefined;
    if (resolved?.startsWith('file:')) continue;
    const name = typeof info.name === 'string' ? info.name : key.slice(marker + 'node_modules/'.length);
    entries.push(makeEntry(name, info.version, resolved));
  }
  return entries;
}

const PNPM_KEY = /^ {2}([^ ].*?):(?:\s.*)?$/;
const PNPM_TARBALL = /^ {4}resolution:.*\btarball:\s*([^,}\s]+)/;

function pnpmKeyEntry(rawKey: string): Entry | undefined {
  const key = rawKey.replace(/^'(.*)'$/, '$1');
  const at = key.indexOf('@', 1);
  if (at < 0) return makeEntry(key, '');
  const rest = key.slice(at + 1);
  const name = key.slice(0, at);
  if (SKIPPED_PROTOCOLS.some((p) => rest.startsWith(p))) return undefined;
  return SOURCE_PREFIXES.some((p) => rest.startsWith(p)) ? makeEntry(name, '', rest) : makeEntry(name, rest);
}

function readPnpmLock(text: string): Entry[] {
  const entries: Entry[] = [];
  let inPackages = false;
  let current: Entry | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      inPackages = line.trimEnd() === 'packages:';
      current = undefined;
      continue;
    }
    if (!inPackages) continue;
    const key = PNPM_KEY.exec(line);
    if (key) {
      current = pnpmKeyEntry(key[1] ?? '');
      if (current) entries.push(current);
      continue;
    }
    const tarball = PNPM_TARBALL.exec(line);
    if (current && tarball?.[1] && !tarball[1].startsWith(DEFAULT_REGISTRY)) {
      current.resolved = tarball[1];
    }
  }
  return entries;
}

function collect(manifests: Manifests): { entries: Entry[]; directNames: Set<string> } {
  const lockEntries: Entry[] = [];
  const pkgEntries: Entry[] = [];
  for (const [path, text] of Object.entries(manifests)) {
    const base = baseName(path);
    if (base === 'package.json') pkgEntries.push(...readPackageJson(path, text));
    else if (base === 'package-lock.json') lockEntries.push(...readPackageLock(path, text));
    else if (base === 'pnpm-lock.yaml') lockEntries.push(...readPnpmLock(text));
  }
  const lockNames = new Set(lockEntries.map((e) => e.name));
  // A source outside the registry is always kept: the lockfile may not have caught up with it yet.
  const entries = [...lockEntries, ...pkgEntries.filter((e) => e.resolved !== undefined || !lockNames.has(e.name))];
  return { entries, directNames: new Set(pkgEntries.map((e) => e.name)) };
}

function entryKey(e: Entry): string {
  return JSON.stringify([e.name, e.version, e.resolved ?? null]);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function changedDependencies(before: Manifests, after: Manifests): DependencyChange[] {
  const beforeKeys = new Set(collect(before).entries.map(entryKey));
  const { entries, directNames } = collect(after);
  const seen = new Set<string>();
  const changes: DependencyChange[] = [];
  for (const entry of entries) {
    const key = entryKey(entry);
    if (beforeKeys.has(key) || seen.has(key)) continue;
    seen.add(key);
    const change: DependencyChange = { name: entry.name, version: entry.version, direct: directNames.has(entry.name) };
    if (entry.resolved !== undefined) change.resolved = entry.resolved;
    changes.push(change);
  }
  return changes.sort((a, b) => compare(a.name, b.name) || compare(a.version, b.version));
}
