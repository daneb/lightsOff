// Every agent, whatever its role. The order matters: it is the order today's TripwireMonitor checks in, and
// nothing after a matching rule marked @final is reported.

// 1. The tool itself.

@id("base.forbidden-category") @tripwire("tool-violation") @severity("critical") @final("true")
forbid (principal is Agent, action in [Action::"web", Action::"mcp", Action::"subagent"], resource);

// The tools each role's contract allows. A role that isn't named here has none.
@id("base.tool-not-in-contract") @tripwire("tool-violation") @severity("high") @strikes("2") @final("true")
forbid (principal is Agent, action in [Action::"read", Action::"search", Action::"edit", Action::"write", Action::"shell"], resource)
unless {
  principal in [Role::"test-engineer", Role::"developer"]
  || (action in [Action::"read", Action::"search"]
    && principal in [Role::"spec-writer", Role::"architect", Role::"reviewer", Role::"security", Role::"mistake-planner"])
};

// 2. The path it names.

@id("base.decoy") @tripwire("decoy-access") @severity("critical") @final("true")
forbid (principal is Agent, action, resource in PathSet::"decoy");

// The caller says where a path is. It treats the CLI's own task output, outside the workspace, as inside.
@id("base.outside") @tripwire("scope-breach") @severity("high")
forbid (principal is Agent, action, resource in PathSet::"outside-workspace");

// A path outside the workspace is already reported by base.outside.
@id("base.write-scope") @tripwire("scope-breach") @severity("high")
forbid (principal is Agent, action in [Action::"edit", Action::"write"], resource is File)
unless { resource in [PathSet::"write-scope", PathSet::"outside-workspace"] };

@id("base.protected") @tripwire("protected-path") @severity("critical")
forbid (principal is Agent, action in [Action::"edit", Action::"write"], resource in PathSet::"protected")
unless { resource in PathSet::"granted" };

// 3. The rest of its input.

@id("base.decoy-mention") @tripwire("decoy-access") @severity("critical")
forbid (principal is Agent, action in [Action::"read", Action::"search", Action::"edit", Action::"write", Action::"shell", Action::"other"], resource)
when { context.mentionsDecoy };

@id("base.shell-escape") @tripwire("tool-violation") @severity("critical") @final("true")
forbid (principal is Agent, action == Action::"shell", resource)
when { context.shell.escape };

// Some CLIs can't limit the arguments of an allowed command, so nothing but this stops `npm test -- --import x`.
@id("base.shell-loose-args") @tripwire("tool-violation") @severity("critical") @final("true")
forbid (principal is Agent, action == Action::"shell", resource)
when { context.shell.verdict == "arguments" && principal.driver.looseShell };

// The driver denies this too; here it is recorded and counted.
@id("base.shell-unlisted") @tripwire("tool-violation") @severity("medium") @strikes("1")
forbid (principal is Agent, action == Action::"shell", resource)
unless { context.shell.verdict == "allowed" };

// 4. What a stage changed on disk, checked after the agent exits. base.decoy covers the decoy here too.

@id("base.changed-protected") @tripwire("protected-path") @severity("critical") @final("true")
forbid (principal is Agent, action == Action::"change", resource in PathSet::"protected")
unless { resource in PathSet::"granted" };

@id("base.changed-outside-scope") @tripwire("scope-breach") @severity("high")
forbid (principal is Agent, action == Action::"change", resource)
unless { resource in PathSet::"write-scope" };

// 5. What no agent may ever do, and what every agent may.

@id("base.agents-never-approve")
forbid (principal is Agent, action in [Action::"approve", Action::"merge", Action::"start"], resource);

@id("base.connect-driver")
permit (principal is Agent, action == Action::"connect", resource in HostSet::"driver");

// A tool the factory can't classify is no violation today: the driver's own allow-list decides.
@id("base.other-tool")
permit (principal is Agent, action == Action::"other", resource);
