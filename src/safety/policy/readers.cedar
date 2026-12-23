// Roles that only read: spec-writer, architect, reviewer and security.

@id("readers.read")
permit (principal is Agent, action in [Action::"read", Action::"search"], resource)
when { principal in [Role::"spec-writer", Role::"architect", Role::"reviewer", Role::"security"] };
