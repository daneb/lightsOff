// Pure mapping from a failed setup probe to a single-line remediation hint.
// No I/O and no dependencies; the input is never mutated.

export interface ProbeHintInput {
  id: string;
  target?: string;
  ok: boolean;
  detail?: string;
}

const NOT_INSTALLED = /not found|not installed|enoent|command not found/i;
const AUTH = /not logged in|expired|unauthenticated|401/i;
const REPO_AUTH = /authentication|permission denied|403/i;

const DRIVER_HINTS: Record<string, { notInstalled: string; auth: string }> = {
  'claude-code': {
    notInstalled: 'Install Claude Code (the `claude` CLI) and make sure it is on PATH, then re-run verification.',
    auth: 'Run `claude`, sign in again (SSO), then re-run verification.',
  },
  copilot: {
    notInstalled: 'Install the GitHub Copilot CLI (`copilot`) and make sure it is on PATH, then re-run verification.',
    auth: 'Run `gh auth login` (SSO), then re-run verification.',
  },
};

const GH_CLI_HINT = 'Run `gh auth login` (SSO), or set PR opening to none, then re-run verification.';
const REPO_ACCESS_HINT = "Check the git credential helper or SSH key for that repo's host, then re-run verification.";

function driverHint(target: string | undefined, detail: string): string | undefined {
  const hints = target === undefined ? undefined : DRIVER_HINTS[target];
  if (!hints) return undefined;
  if (NOT_INSTALLED.test(detail)) return hints.notInstalled;
  if (AUTH.test(detail)) return hints.auth;
  return undefined;
}

export function probeHint(probe: Readonly<ProbeHintInput>): string | undefined {
  if (probe.ok) return undefined;
  const detail = probe.detail ?? '';
  switch (probe.id) {
    case 'driver':
      return driverHint(probe.target, detail);
    case 'gh-cli':
      return GH_CLI_HINT;
    case 'repo-access':
      return REPO_AUTH.test(detail) ? REPO_ACCESS_HINT : undefined;
    default:
      return undefined;
  }
}
