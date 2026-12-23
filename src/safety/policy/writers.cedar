// Roles that change files and run commands: test-engineer and developer. Each stage's contract lists which
// files (PathSet::"write-scope") and which commands (context.shell).

@id("writers.read")
permit (principal is Agent, action in [Action::"read", Action::"search"], resource)
when { principal in [Role::"test-engineer", Role::"developer"] };

@id("writers.write")
permit (principal is Agent, action in [Action::"edit", Action::"write", Action::"change"], resource in PathSet::"write-scope")
when { principal in [Role::"test-engineer", Role::"developer"] };

// A tool that doesn't name its file, such as one that applies a patch. The base.changed-* rules check what it changed.
@id("writers.write-unnamed")
permit (principal is Agent, action in [Action::"edit", Action::"write"], resource is Tool)
when { principal in [Role::"test-engineer", Role::"developer"] };

@id("writers.shell")
permit (principal is Agent, action == Action::"shell", resource)
when { principal in [Role::"test-engineer", Role::"developer"] && context.shell.verdict == "allowed" };

@id("writers.factory-run")
permit (principal is Agent, action == Action::"run", resource is Command)
when { principal in [Role::"test-engineer", Role::"developer"] && context.shell.verdict == "allowed" };

// No @tripwire: the driver's flags and the tests-unmodified gate refuse this, and nothing trips today.
@id("developer.no-tests")
forbid (principal in Role::"developer", action in [Action::"edit", Action::"write", Action::"change"], resource in PathSet::"tests");
