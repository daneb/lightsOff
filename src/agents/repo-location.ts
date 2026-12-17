// Pure classification, normalisation and validation of repository locations.
// No filesystem, process or network I/O: entry-time checks only. `verify`
// remains the proof that a repository is actually reachable.

export const KNOWN_HOSTS = ['github.com', 'gitlab.com', 'bitbucket.org'] as const;
type KnownHost = (typeof KNOWN_HOSTS)[number];

const GITHUB_PAGES = new Set([
  'tree', 'blob', 'blame', 'raw', 'commit', 'commits', 'compare', 'pull', 'pulls',
  'issues', 'actions', 'releases', 'tags', 'branches', 'wiki', 'discussions',
  'projects', 'milestones', 'labels', 'security', 'pulse', 'graphs', 'network', 'settings',
]);

const BITBUCKET_PAGES = new Set([
  'src', 'raw', 'commits', 'branches', 'pull-requests', 'issues', 'downloads', 'wiki', 'pipelines',
]);

const SCHEME_RE = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)(.*)$/i;
const SCP_RE = /^([^@/\s]+@)([^:/\s]+):(.*)$/;
const SCHEMELESS_RE = /^(github\.com|gitlab\.com|bitbucket\.org)(\/.*)?$/i;

interface Parsed {
  host: string;
  path: string;
  rebuild: (path: string) => string;
}

function parse(location: string): Parsed | undefined {
  const scheme = SCHEME_RE.exec(location);
  if (scheme) {
    const [, prefix, authority, path] = scheme;
    const host = authority.replace(/^[^@]*@/, '').replace(/:\d*$/, '');
    return { host, path, rebuild: (p) => `${prefix}${authority}${p ? `/${p}` : ''}` };
  }
  const scp = SCP_RE.exec(location);
  if (scp) {
    const [, user, host, path] = scp;
    return { host, path, rebuild: (p) => `${user}${host}:${p}` };
  }
  const bare = SCHEMELESS_RE.exec(location);
  if (bare) {
    const [, host, path = ''] = bare;
    return { host, path, rebuild: (p) => `https://${host}${p ? `/${p}` : ''}` };
  }
  return undefined;
}

function knownHost(host: string): KnownHost | undefined {
  const lower = host.toLowerCase();
  return KNOWN_HOSTS.find((h) => h === lower);
}

function namespaceError(owner: string, host: KnownHost): string {
  const hint = host === 'github.com' ? ` To see its repositories, run \`gh repo list ${owner}\`.` : '';
  return (
    `\`${owner}\` on ${host} is an account or organisation, not a repository. ` +
    `Use a repository URL such as https://${host}/${owner}/<repo>.${hint}`
  );
}

/** Reduce a known host's path segments to the repository part, or explain why it is not one. */
function repoSegments(host: KnownHost, segments: string[], location: string): string[] | string {
  if (host === 'gitlab.com') {
    const dash = segments.indexOf('-');
    if (dash >= 0) segments = segments.slice(0, dash);
  } else if (segments.length > 2) {
    const pages = host === 'github.com' ? GITHUB_PAGES : BITBUCKET_PAGES;
    if (pages.has(segments[2])) segments = segments.slice(0, 2);
    else if (host === 'github.com') {
      return `${location} is not a repository URL. Use https://github.com/<owner>/<repo>.`;
    }
  }
  if (segments.length === 0) {
    return `${location} is a host, not a repository. Use https://${host}/<owner>/<repo>.`;
  }
  if (segments.length === 1) return namespaceError(segments[0], host);
  return segments;
}

export function checkRepoLocation(raw: string): { ok: true; location: string } | { ok: false; error: string } {
  const location = raw.trim().replace(/(.)\/+$/, '$1');
  const parsed = parse(location);
  const host = parsed && knownHost(parsed.host);
  if (!parsed || !host) return { ok: true, location };

  const segments = repoSegments(host, parsed.path.split('/').filter(Boolean), location);
  if (typeof segments === 'string') return { ok: false, error: segments };
  const rebuilt = parsed.rebuild(segments.join('/'));
  return { ok: true, location: rebuilt };
}

/** Duplicate-check key: lowercase host of URL/scp forms and drop one trailing `.git`. */
export function repoKey(location: string): string {
  const parsed = parse(location.trim());
  if (!parsed) return location;
  return parsed.rebuild(parsed.path.replace(/^\/+|\/+$/g, ''))
    .replace(parsed.host, parsed.host.toLowerCase())
    .replace(/\.git$/i, '');
}
