# ADR-0013: Retain cross-platform foreground recovery for Web Chat

- Status: Accepted; retains existing behavior
- Date: 2026-11-30
- Related: [Private Chat recovery](../PRIVATE_CHAT.md#断线恢复)

## Context

A browser can suspend delivery of server-sent events (SSE) while a page is
hidden. An open `EventSource` and a server reporting that a turn is running
do not establish that the browser received every event. Web Chat does not
replay missed events. Conversely, Windows Chrome can mark a minimized or
[fully occluded window](https://github.com/chromium/chromium/blob/main/docs/windows_native_window_occlusion_tracking.md)
as hidden even when no connection failed. Rebuilding history when the user
returns can therefore cause a brief reconnect indicator and a perceptible pause.

## Decision

Keep the [existing foreground recovery policy](../../packages/web-ui/static/chat.js#L2152)
on desktop and mobile. When the page becomes visible again, if the client
still considers a turn running or the page was hidden for at least 90 seconds,
close the old SSE connection, reattach the session, rebuild the timeline from
`/messages`, and open a new SSE connection. Becoming hidden only records when
the page was hidden. Ordinary SSE reconnect and back-forward cache restoration
remain separate paths and do not themselves force a history refresh.

## Trade-off

Accept the occasional redundant history read and brief pause rather than assume
desktop Chrome always delivers events while hidden. A browser or device split,
a short minimum background interval, and a status-only check would not establish
that no events were missed. The history refresh recovers saved messages, not
every transient event. Event IDs and bounded replay could reduce the cost, but
the added protocol and recovery complexity is not justified by this issue.
