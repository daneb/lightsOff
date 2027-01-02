import { trackAtLeast, type Track } from '../../core/config.ts';
import type { IssueLink, MergeFacts } from '../merge-policy.ts';
import { matchAnyForbidden } from '../tripwires.ts';
import { buildRequest, factoryPrincipal, type Entity, type PolicyRequest, type Value } from './request.ts';

/**
 * Pure builders for the merge and start policy requests. The issue's URL and its injection-marker text never
 * reach the request: only the repo, the author association and the number of markers do.
 */

const SHOWN_FILES = 3;

const resource = (type: string, id: string, attrs: Record<string, Value> = {}): Entity => ({ uid: { type, id }, attrs, parents: [] });

function matchingFiles(files: string[], patterns: string[]): { shown: string[]; count: number } {
  const hits = files.filter((p) => matchAnyForbidden(p, patterns));
  return { shown: hits.slice(0, SHOWN_FILES), count: hits.length };
}

function issueContext(issue: IssueLink): Record<string, Value> {
  return {
    repo: issue.repo,
    authorAssociation: issue.authorAssociation.toUpperCase(),
    authorLabel: issue.authorAssociation || 'unknown',
    injectionMarkers: issue.injection.length,
  };
}

export function mergeRequest(prUrl: string, facts: MergeFacts): PolicyRequest {
  const critical = matchingFiles(facts.changedFiles, facts.criticalPaths);
  const protectedHit = matchingFiles(facts.changedFiles, facts.protectedPaths);
  const sameRepo = !!facts.issue && !!facts.prRepo && facts.prRepo.toLowerCase() === facts.issue.repo.toLowerCase();
  const context: Record<string, Value> = {
    track: facts.track,
    repoAllows: facts.repoAllows,
    slices: facts.slices,
    reusedSlices: facts.reusedSlices,
    grants: [...facts.grants],
    grantCount: facts.grants.length,
    criticalFiles: critical.shown,
    criticalFileCount: critical.count,
    protectedFiles: protectedHit.shown,
    protectedFileCount: protectedHit.count,
    tripwires: facts.tripwires,
    securityFindings: facts.securityFindings,
    testCorrections: facts.testCorrections ?? 0,
    noBehaviourChange: facts.noBehaviourChange ?? false,
    sameRepo,
  };
  if (facts.issue) context.issue = issueContext(facts.issue);
  return buildRequest(factoryPrincipal('integrator'), 'merge', resource('PR', prUrl, { factoryRepo: facts.factoryRepo }), context);
}

export function startRequest(workId: string, facts: {
  track: Track;
  approvalFrom: Track;
  grants: string[];
  dependsOn: string[];
  touchesCriticalPaths: boolean;
  noBehaviourChange?: boolean;
}): PolicyRequest {
  return buildRequest(factoryPrincipal('dispatcher'), 'start', resource('Plan', workId), {
    track: facts.track,
    approvalFrom: facts.approvalFrom,
    trackNeedsApproval: trackAtLeast(facts.track, facts.approvalFrom),
    grants: [...facts.grants],
    grantCount: facts.grants.length,
    dependencyCount: facts.dependsOn.length,
    touchesCriticalPaths: facts.touchesCriticalPaths,
    noBehaviourChange: facts.noBehaviourChange ?? false,
  });
}
