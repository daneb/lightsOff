// Roles that only read: spec-writer, architect, reviewer, security and mistake-planner.

@id("readers.read")
permit (principal is Agent, action in [Action::"read", Action::"search"], resource)
when { principal in [Role::"spec-writer", Role::"architect", Role::"reviewer", Role::"security", Role::"mistake-planner"] };
