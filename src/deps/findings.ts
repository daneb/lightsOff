import type { DependencyChange } from './changes.ts';
import type { PackageFacts } from './registry.ts';
import type { SecurityFinding } from '../contracts/schemas.ts';
import { POPULAR } from './popular.ts';

const CWE = 'CWE-1357';
const MIN_AGE_MS = 7 * 86_400_000;
const MIN_POPULAR_LENGTH = 5;

/** Findings for newly added npm packages that a person should review, in the order of `changes`. Pure. */
export function dependencyFindings(
  changes: DependencyChange[],
  facts: Map<string, PackageFacts>,
  now: Date,
): SecurityFinding[] {
  return changes.flatMap((change) => findingsFor(change, facts.get(`${change.name}@${change.version}`), now));
}

function findingsFor(change: DependencyChange, facts: PackageFacts | undefined, now: Date): SecurityFinding[] {
  const label = change.version === '' ? change.name : `${change.name}@${change.version}`;
  const finding = (severity: SecurityFinding['severity'], text: string, remediation: string): SecurityFinding => ({
    severity,
    message: `${label}: ${text}`,
    remediation,
    cwe: CWE,
  });

  if (change.resolved !== undefined) {
    return [finding('high', `comes from ${withoutSecrets(change.resolved)}, not the npm registry`, 'Check that this source is trusted, or use the registry version.')];
  }
  if (!facts || facts.error !== undefined) {
    const reason = facts?.error !== undefined ? `: ${facts.error}` : '';
    return [finding('high', `could not be checked${reason}`, 'Check this package by hand before merging.')];
  }

  const out: SecurityFinding[] = [];
  if (!facts.exists) {
    out.push(finding('high', 'is not in the npm registry', 'Check the package name; it may be a typo or a private package.'));
  } else {
    const date = facts.publishedAt ?? facts.createdAt;
    const time = date === undefined ? NaN : Date.parse(date);
    if (Number.isNaN(time)) {
      out.push(finding('high', 'could not be checked: no usable publish date', 'Check when this package was published before merging.'));
    } else if (now.getTime() - time < MIN_AGE_MS) {
      out.push(finding('high', 'was published less than 7 days ago', 'Wait for the version to age, or review its code before merging.'));
    }
  }
  const popular = change.direct ? lookalikeOf(change.name) : undefined;
  if (popular !== undefined) {
    out.push(finding('high', `looks like the popular package ${popular}`, `Check that you meant this package and not ${popular}.`));
  }
  if (facts.installScripts) {
    out.push(finding('medium', 'runs a script on install', 'Review the install script before merging.'));
  }
  return out;
}

/** A source may carry a login or token in its URL. Findings are stored and shown, so leave those parts out. */
function withoutSecrets(source: string): string {
  return source.replace(/\/\/[^/]*@/, '//').replace(/\?[^#]*/, '');
}

function lookalikeOf(name: string): string | undefined {
  if (POPULAR.includes(name)) return undefined;
  return POPULAR.find((p) => p.length >= MIN_POPULAR_LENGTH && oneEditApart(name, p));
}

/** True when one insertion, deletion, substitution or adjacent transposition turns `a` into `b`. */
function oneEditApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}
