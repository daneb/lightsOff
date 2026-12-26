import { exec } from '../sandbox/exec.ts';
import type { SecurityFinding } from '../contracts/schemas.ts';
import { changedDependencies, type DependencyChange, type Manifests } from './changes.ts';
import { dependencyFindings } from './findings.ts';
import { lookup, type FetchJson, type PackageFacts } from './registry.ts';

const MANIFEST_NAMES = new Set(['package.json', 'package-lock.json', 'pnpm-lock.yaml']);
const MAX_OUTPUT_BYTES = 100_000_000;
const GIT_TIMEOUT_MS = 60_000;
const MAX_CONCURRENT = 8;
const MAX_LOOKUPS = 1000;

function isManifest(path: string): boolean {
  const base = path.slice(path.lastIndexOf('/') + 1);
  return MANIFEST_NAMES.has(base) && !path.startsWith('node_modules/') && !path.includes('/node_modules/');
}

async function git(dir: string, args: string[]): Promise<string> {
  const r = await exec('git', args, { cwd: dir, maxOutputBytes: MAX_OUTPUT_BYTES, timeoutMs: GIT_TIMEOUT_MS });
  if (r.timedOut) throw new Error(`git ${args.join(' ')}: timed out`);
  if (r.truncated) throw new Error(`git ${args.join(' ')}: output truncated`);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} exited ${r.code}: ${r.stderr.trim()}`);
  return r.stdout;
}

async function readManifests(dir: string, ref: string): Promise<Manifests> {
  const listing = await git(dir, ['ls-tree', '-r', '-z', '--name-only', '--end-of-options', ref]);
  const manifests: Manifests = {};
  for (const path of listing.split('\0').filter((p) => p !== '' && isManifest(p))) {
    manifests[path] = await git(dir, ['show', '--end-of-options', `${ref}:${path}`]);
  }
  return manifests;
}

function isJsonObject(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/** Leaves out `.json` manifests that are not JSON objects: always at `base`, at `head` only when unchanged. */
function dropBrokenJson(before: Manifests, after: Manifests): void {
  for (const [path, text] of Object.entries(after)) {
    if (path.endsWith('.json') && text === before[path] && !isJsonObject(text)) delete after[path];
  }
  for (const [path, text] of Object.entries(before)) {
    if (path.endsWith('.json') && !isJsonObject(text)) delete before[path];
  }
}

async function lookupAll(changes: DependencyChange[], fetchJson: FetchJson): Promise<Map<string, PackageFacts>> {
  const queue = changes.filter((c) => c.resolved === undefined).slice(0, MAX_LOOKUPS);
  const facts = new Map<string, PackageFacts>();
  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const change = queue[next++]!;
      facts.set(`${change.name}@${change.version}`, await lookup(change.name, change.version, fetchJson));
    }
  };
  await Promise.all(Array.from({ length: MAX_CONCURRENT }, worker));
  return facts;
}

function failure(err: unknown): SecurityFinding {
  const message = err instanceof Error ? err.message : String(err);
  return {
    severity: 'high',
    message: `dependencies could not be checked: ${message}`,
    remediation: 'Check the added dependencies by hand before merging.',
    cwe: 'CWE-1357',
  };
}

/** Findings for the npm packages that `head` adds to `base` in the git repository `dir`. Never rejects. */
export async function checkDependencies(
  dir: string,
  base: string,
  head: string,
  changedPaths: string[],
  fetchJson: FetchJson,
  now: Date = new Date(),
): Promise<SecurityFinding[]> {
  if (!changedPaths.some(isManifest)) return [];
  try {
    const before = await readManifests(dir, base);
    const after = await readManifests(dir, head);
    dropBrokenJson(before, after);
    const changes = changedDependencies(before, after);
    return dependencyFindings(changes, await lookupAll(changes, fetchJson), now);
  } catch (err) {
    return [failure(err)];
  }
}
