# ADR-0014: Keep the workspace scheduler across TUI and Web handoff

- Status: Accepted
- Updates: [ADR-0009](0009-web-background-services.md)

An interactive CLI runs enabled workspace tasks as soon as the workspace is trusted.
Treat `.dscode/schedules.yaml` as active content: Pi's implicit trust for a directory
without Pi resources is not enough. Reuse the normal project trust decision on the
first schedule load or edit. There is no separate scheduler switch or status command.

The CLI keeps one scheduler and workspace lock throughout `/web` and `/tui`. Handoff
changes only the destination, after the receiving conversation is ready. This preserves
timers and busy retry state, and avoids a window in which another process could acquire
the lock. During a handoff, new submissions get `busy` and use the existing bounded
retry; turns already accepted block handoff. Failed Web startup leaves the TUI as the
destination. Takeback suspends Web admission reversibly: cancellation reopens Web;
successful restoration routes to the TUI and closes Web. An unexpected Web shutdown
does not silently route to the stale TUI branch.

TUI runs `session` tasks, never `source` tasks. Web still owns its HTTP listener and
IM accounts and handles source delivery as before. Both hosts decline new interactive
approvals for scheduled work without changing the user’s permission mode. Exiting
the CLI releases its lock and stops scheduling; missed occurrences are not replayed.
The independently deployed Server retains its own scheduler lifecycle.
