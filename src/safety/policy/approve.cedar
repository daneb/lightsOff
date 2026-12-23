// Only the local user may approve work.

@id("approve.user")
permit (principal == User::"local", action == Action::"approve", resource);
