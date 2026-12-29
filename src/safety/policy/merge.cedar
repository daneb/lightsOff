// When the factory may merge its own PR without a human. Mirrors mergeDecision in src/safety/merge-policy.ts.
// Every forbid but merge.no-issue starts with `context has issue`: without an issue only that one reason is given.

@id("merge.from-issue")
permit (principal == Factory::"integrator", action == Action::"merge", resource is PR)
when { context has issue };

@id("merge.no-issue") @reason("not from an issue")
forbid (principal, action == Action::"merge", resource)
when { !(context has issue) };

@id("merge.factory-repo") @reason("the factory's own repo always needs a human review")
forbid (principal, action == Action::"merge", resource)
when { context has issue && resource.factoryRepo };

@id("merge.repo-off") @reason("auto-merge is turned off for this repo")
forbid (principal, action == Action::"merge", resource)
when { context has issue && !context.repoAllows };

@id("merge.other-repo") @reason("the issue is not in this PR's repo ({issue.repo})")
forbid (principal, action == Action::"merge", resource)
when { context has issue && !context.sameRepo };

@id("merge.author") @reason("the issue's author is not a repo collaborator ({issue.authorLabel})")
forbid (principal, action == Action::"merge", resource)
when { context has issue && !(["OWNER", "MEMBER", "COLLABORATOR"].contains(context.issue.authorAssociation)) };

@id("merge.injection") @reason("the issue text contains prompt-injection markers")
forbid (principal, action == Action::"merge", resource)
when { context has issue && context.issue.injectionMarkers != 0 };

@id("merge.track") @reason("track {track} is above S")
forbid (principal, action == Action::"merge", resource)
when { context has issue && !(["XS", "S"].contains(context.track)) };

@id("merge.slices") @reason("{slices} slices (stacked PRs)")
forbid (principal, action == Action::"merge", resource)
when { context has issue && context.slices != 1 };

@id("merge.reused") @reason("resumed run: reused slices were checked in an earlier run")
forbid (principal, action == Action::"merge", resource)
when { context has issue && context.reusedSlices != 0 };

@id("merge.grants") @reason("path grants: {grants}")
forbid (principal, action == Action::"merge", resource)
when { context has issue && context.grantCount != 0 };

@id("merge.critical") @reason("touches critical paths: {criticalFiles}")
forbid (principal, action == Action::"merge", resource)
when { context has issue && context.criticalFileCount != 0 };

@id("merge.protected") @reason("touches protected paths: {protectedFiles}")
forbid (principal, action == Action::"merge", resource)
when { context has issue && context.protectedFileCount != 0 };

@id("merge.tripwires") @reason("{tripwires} tripwire(s) fired")
forbid (principal, action == Action::"merge", resource)
when { context has issue && context.tripwires != 0 };

@id("merge.security") @reason("{securityFindings} security finding(s)")
forbid (principal, action == Action::"merge", resource)
when { context has issue && context.securityFindings != 0 };

@id("merge.test-corrections") @reason("tests changed after the developer reported a problem with them, in {testCorrections} slice(s)")
forbid (principal, action == Action::"merge", resource)
when { context has issue && context.testCorrections != 0 };

@id("merge.no-behaviour-change") @reason("work without a behaviour change always needs a human review")
forbid (principal, action == Action::"merge", resource)
when { context has issue && context.noBehaviourChange };
