export interface PackageFacts {
  exists: boolean;
  /** When this version was published, as the registry gives it. */
  publishedAt?: string;
  /** When the package's first version was published. */
  createdAt?: string;
  /** Whether the version runs a script on install. */
  installScripts?: boolean;
  /** Set when there was no usable answer. `exists` is then false and means nothing. */
  error?: string;
}

export type FetchJson = (url: string) => Promise<{ status: number; body: unknown }>;

const REGISTRY = 'https://registry.npmjs.org/';
const NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i;
const MAX_NAME_LENGTH = 214;
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall'];

type Obj = Record<string, unknown>;

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(obj: unknown, key: string): unknown {
  return isObject(obj) && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function ownString(obj: unknown, key: string): string | undefined {
  const value = own(obj, key);
  return typeof value === 'string' ? value : undefined;
}

function isValidName(name: string): boolean {
  return name.length <= MAX_NAME_LENGTH && NAME_PATTERN.test(name);
}

function packageUrl(name: string): string {
  return REGISTRY + name.replace('/', '%2F');
}

function hasInstallScripts(manifest: unknown): boolean {
  // Set for native add-ons, which npm builds on install even without a script of their own.
  if (own(manifest, 'gypfile') === true || own(manifest, 'hasInstallScript') === true) return true;
  const scripts = own(manifest, 'scripts');
  return INSTALL_SCRIPTS.some((key) => ownString(scripts, key) !== undefined);
}

function readFacts(body: unknown, version: string): PackageFacts {
  const versions = own(body, 'versions');
  if (!isObject(versions)) return { exists: false, error: 'registry answer has no versions object' };
  const time = own(body, 'time');
  const createdAt = ownString(time, 'created');
  if (version === '') return { exists: true, createdAt };
  if (!Object.hasOwn(versions, version)) return { exists: false };
  return {
    exists: true,
    createdAt,
    publishedAt: ownString(time, version),
    installScripts: hasInstallScripts(versions[version]),
  };
}

export async function lookup(name: string, version: string, fetchJson: FetchJson): Promise<PackageFacts> {
  if (!isValidName(name)) return { exists: false, error: `invalid package name: ${JSON.stringify(name)}` };
  try {
    const { status, body } = await fetchJson(packageUrl(name));
    if (status === 404) return { exists: false };
    if (status !== 200) return { exists: false, error: `registry answered status ${status}` };
    return readFacts(body, version);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { exists: false, error: `registry lookup failed: ${message}` };
  }
}
