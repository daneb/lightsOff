// Starting work without a person's approval. Mirrors needsApproval/approvalReason in src/agents/supervisor.ts.
// Only the first reason that applies is named, so each forbid also requires that the ones above it don't apply.

@id("start.dispatcher")
permit (principal == Factory::"dispatcher", action == Action::"start", resource is Plan);

@id("start.dependencies") @reason("this work builds on other work items: merge the PRs of the work items it builds on first")
forbid (principal, action == Action::"start", resource)
when { context.dependencyCount != 0 };

@id("start.grants") @reason("this work has path grants")
forbid (principal, action == Action::"start", resource)
when { context.dependencyCount == 0 && context.grantCount != 0 };

@id("start.critical") @reason("this work touches critical paths")
forbid (principal, action == Action::"start", resource)
when { context.dependencyCount == 0 && context.grantCount == 0 && context.touchesCriticalPaths };

@id("start.track") @reason("track ≥ {approvalFrom}")
forbid (principal, action == Action::"start", resource)
when { context.dependencyCount == 0 && context.grantCount == 0 && !context.touchesCriticalPaths && context.trackNeedsApproval };

@id("start.no-behaviour-change") @reason("this work must not change behaviour")
forbid (principal, action == Action::"start", resource)
when { context.dependencyCount == 0 && context.grantCount == 0 && !context.touchesCriticalPaths && !context.trackNeedsApproval && context.noBehaviourChange };
