// The factory's own steps. Factory::"check" (tests and lint) has no rule here, so it gets no network.

@id("factory.install-registries")
permit (principal == Factory::"install", action == Action::"connect", resource in HostSet::"registries");
