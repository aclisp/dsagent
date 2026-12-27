# HTTP Adapter API

The server exposes one REST + SSE surface per workspace. All routes are prefixed `/v1`. Request and
response bodies are JSON; a non-2xx reply is `{ "error": "<code>" }`.

## Overview: orchestrating HTTP calls

Sessions are long-lived, turns are asynchronous, and interactive UI requests arrive over the same
stream they must be answered on. The client drives everything through a small loop of individual
HTTP calls.

```ts
const base = "http://127.0.0.1:8787";

// 1. Create a session against a configured workspace.
const { id: sessionId } = await createSession(base, "main");

// 2. Open the event stream once and keep it open for the session's lifetime.
const events = openEventStream(`${base}/v1/sessions/${sessionId}/events`);

// 3. Start a turn. Everything after this arrives over the stream.
const { id: turnId, status } = await startTurn(base, sessionId, "Add validation to the login form");

events.on("turn", ({ status, output }) => {
  if (status === "completed") render(output ?? "");       // terminal — session is "idle" again
  if (status === "failed" || status === "aborted") handleFailure(status);
});
events.on("assistant_text_delta", ({ delta }) => render(delta));
events.on("tool", ({ phase, name, args }) => renderTool(phase, name, args));
events.on("ui_request", async ({ request }) => {
  // 4. Every request must be answered or the turn never finishes.
  const answer = await showDialog(request);               // confirm | select | input | editor
  await respondToUiRequest(base, sessionId, request.id, answer);
});

// 5. Later: stop the session and release its agent.
await fetch(`${base}/v1/sessions/${sessionId}`, { method: "DELETE" });
```

The request helpers are plain HTTP (`openEventStream` is your own reader — it parses the
`\n\n`-framed SSE described under Events):

```ts
async function createSession(base: string, workspaceId: string) {
  const res = await fetch(`${base}/v1/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspaceId }),
  });
  return res.json(); // { id, workspaceId, persisted: true, resumed, status: "idle" }
}

async function startTurn(base: string, sessionId: string, message: string) {
  const res = await fetch(`${base}/v1/sessions/${sessionId}/turns`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message }),
  });
  return res.json(); // { id, status: "running" }
}

async function respondToUiRequest(base: string, sessionId: string, requestId: string, answer: object) {
  await fetch(`${base}/v1/sessions/${sessionId}/ui-requests/${requestId}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(answer),
  });
}
```

Rules that shape this loop:

- **One active turn per session.** A second `POST /turns` while a turn is running returns
  `409 turn_in_progress`. Different sessions run concurrently.
- **UI requests block the turn.** The agent stops and waits for a response; an unanswered
  `ui_request` leaves the turn `running` indefinitely. Always answer, or `cancelled`.
- **Reconnecting is safe.** By default a new `GET /events` connection immediately replays the latest `turn`
  event, the session's retained `ui_event`s (status, widgets, title, working state), and any pending
  `ui_request`s — so a client can reconnect mid-turn and answer outstanding dialogs.
- **A turn ends with a `turn` event**, never with the REST response (the REST response is just the
  `202` acknowledgement).

## Endpoints

| Method | Path | Description | Success |
| --- | --- | --- | --- |
| `GET` | `/health` | Liveness | `200` `{ "status": "ok" }` |
| `GET` | `/v1/sessions` | Most recent session per workspace | `200` `{ "sessions": [...] }` |
| `POST` | `/v1/sessions` | Create or resume a session | `201` descriptor |
| `GET` | `/v1/sessions/:sessionId` | Session status | `200` descriptor |
| `GET` | `/v1/sessions/:sessionId/messages` | Conversation history of an active session | `200` `{ "messages": [...] }` |
| `DELETE` | `/v1/sessions/:sessionId` | Abort, close streams, dispose agent | `204` |
| `GET` | `/v1/sessions/:sessionId/events` | SSE event stream | `200` `text/event-stream` |
| `POST` | `/v1/sessions/:sessionId/turns` | Start a turn | `202` `{ id, status }` |
| `POST` | `/v1/sessions/:sessionId/turns/:turnId/abort` | Abort a running turn | `202` `{ id, status }` |
| `POST` | `/v1/sessions/:sessionId/ui-requests/:requestId/responses` | Answer a UI request | `204` |

### Sessions

`GET /v1/sessions` — one entry per configured workspace, in configuration order:

```json
{
  "sessions": [
    { "workspaceId": "main", "active": true, "session": { "id": "…", "workspaceId": "main", "persisted": true, "status": "idle" } },
    { "workspaceId": "other", "active": false, "session": { "id": "…", "name": "…", "firstMessage": "…", "messageCount": 12, "modified": "2026-08-04T12:00:00.000Z" } }
  ]
}
```

- Active workspaces carry the live session descriptor (`status`: `idle` / `running` /
  `aborting`); a session still disposing counts as active.
- Inactive workspaces carry the most recently modified persisted session — the resume
  target for `POST /v1/sessions { resumeSessionId }` — with `name` omitted when unset,
  or `session: null` when the workspace has no history yet.

The list can be scoped to one workspace with `?workspaceId=<id>`: only that entry is
returned, and an unknown id yields `404 workspace_not_found`. When the server is created
with `requireWorkspaceIdForSessionList: true`, the param becomes mandatory — a request
without it returns `400 invalid_session_request` and no workspace is scanned. This is
the capability-URL mode: the workspace id is a secret that gates the API surface, so the
list never enumerates ids to anonymous callers.

`POST /v1/sessions` — body:

```json
{ "workspaceId": "main", "resumeSessionId": "0193f4ca-…" }
```

- `workspaceId` (required): one of the IDs configured on the server; maps to the server-controlled
  path the agent is rooted at.
- `resumeSessionId` (optional): resumes the persisted session with that ID — the new session takes
  that ID (`resumed: true`). Returns `404 persistent_session_not_found` when absent, or
  `409 session_already_active` when already active.
- At most one active session per workspace: creating or resuming while the workspace has an active
  session returns `409 workspace_session_active`.

`201` response and the descriptor returned by `GET /v1/sessions/:sessionId`:

```json
{ "id": "…", "workspaceId": "main", "persisted": true, "resumed": false, "status": "idle" }
```

`status` is `idle`, `running`, or `aborting`. Sessions are always persisted on disk.

The server does not automatically prune session files. Compaction reduces the model context
while retaining the full persisted history, including compacted-out messages and branches.
Users manage disk usage through explicit cleanup.

### Messages

`GET /v1/sessions/:sessionId/messages` returns the active session's conversation
history:

```json
{
  "messages": [
    { "role": "user", "timestamp": 1770206400000, "content": [{ "type": "text", "text": "Fix the login form" }] },
    { "role": "assistant", "timestamp": 1770206401000, "content": [{ "type": "text", "text": "On it." }, { "type": "toolCall", "id": "…", "name": "read", "arguments": { "path": "login.ts" } }] },
    { "role": "toolResult", "timestamp": 1770206402000, "toolCallId": "…", "toolName": "read", "isError": false, "content": [{ "type": "text", "text": "…" }] },
    { "role": "compactionSummary", "timestamp": 1770206403000, "summary": "…" }
  ]
}
```

- Active sessions only — an inactive or unknown session returns
  `404 session_not_found`; resume it first, then fetch its messages.
- The transcript is the session's current context view: after compaction it starts with
  a `compactionSummary` followed by the retained tail.
- Thinking and image content are omitted. While a turn is running, the snapshot may
  include the in-progress assistant message.

#### Optional paging and synchronization

Without a query the response above is unchanged. `?limit=10` selects the newest page;
`?before=<cursor>` reads older turns and `?after=<cursor>` reads newer turns, oldest first.
Both directions accept `limit` (1–100, default 10). Combining directions or supplying an
invalid limit returns `400 invalid_history_query`. Pages target 256 KiB of JSON but do not
split a user turn and its tool results. A single turn can exceed the target. A leading
compaction summary and any retained partial turn count as one group.

Paged responses add `page` with opaque `before` and `after` cursors, `hasEarlier`, `hasLater`,
`active`, `mutableFrom`, `version`, `reset` and `terminal` (latest terminal turn ID and
status on the newest idle page, otherwise `null`). User messages also carry a `cursor` for the
gap before that turn. Keep `before` for backfill. For catch-up, replace the provisional tail
with each `after` response and continue while `hasLater`. `mutableFrom` is the zero-based
index of the first provisional message or `null`; `after` excludes this tail. An invalidated
cursor (e.g. reload or compaction) returns the newest page with `reset: true`, not a delta.

With `/events?history=1` the first frame is `history` with a `version` for the stable
transcript and turn state. If it differs from the snapshot, close the stream, sync and
reopen. Only active turns are replayed. Live terminal `turn` events include
`history: { previous, after, version }`. Advance only if the whole turn was observed and
`previous` matches the current `after`; otherwise sync from the last confirmed cursor.

### Turns

```json
{ "message": "Add validation to the login form", "clientId": "8c1fa2c4-…" }
```

- `message` (required): the user prompt to run.
- `clientId` (optional): opaque caller identifier, echoed in the `running` event — clients
  use it to suppress their own echo of the submitted message.

`202` acknowledges with `{ "id": "<turnId>", "status": "running" }`. The investigation happens
concurrently; the outcome is delivered only as the terminal `turn` event on the stream.

`POST /v1/sessions/:sessionId/turns/:turnId/abort` is idempotent — repeated aborts share one attempt
— and replies `202 { "id": "<turnId>", "status": "aborting" }`. The turn then ends `aborted`, or
`failed` when the abort itself fails.

## Events (SSE)

Frames are `\n\n`-separated:

```
event: <type>
data: { <HttpAdapterEvent JSON> }
```

Event types:

| type | fields | meaning |
| --- | --- | --- |
| `turn` | `turnId`, `status`, `output?`, `error?`, `message?`, `clientId?` | Lifecycle: `running` (with `message` = submitted text and `clientId` = submitter's id, when provided) / `aborting`, terminal `completed` (with `output` = assistant text produced by this turn, or `null` for UI-only commands), `failed` (with `error` = failure reason), `aborted` |
| `assistant_text_delta` | `turnId`, `delta` | Incremental assistant output |
| `thinking_start` | `turnId` | Model began thinking (thinking content is not streamed) |
| `thinking_end` | `turnId` | Model finished thinking |
| `compaction_start` | `turnId` | Context summarization began |
| `compaction_end` | `turnId` | Context summarization finished |
| `tool` | `turnId`, `phase`, `toolCallId`, `name`, `args`, plus `partialResult` on `updated`, or `result`/`isError` on `completed` | Tool call lifecycle (`started` / `updated` / `completed`) |
| `ui_request` | `turnId`, `request` | Interactive dialog to answer |
| `ui_event` | `turnId`, `event` | Extension UI state: `status`, `widget`, `title`, `working_*`, `hidden_thinking_label`, `notify`, `editor_text` |
| `extension_error` | `turnId`, `error` (`extensionPath`, `event`, `message`) | Extension handler failure |
| `ping` | — | Heartbeat sent roughly every 30 seconds to keep the connection alive; its absence signals a stale connection |

`turnId` is `null` for events emitted outside an active turn (for example UI updates at session
startup).

`thinking_start`/`thinking_end` and `compaction_start`/`compaction_end` are activity indicators:
show a progress state between the pair and clear it on any terminal `turn` event — an aborted turn
may never emit the matching `_end`. They are not replayed on reconnect.

The server sends a `ping` event roughly every 30 seconds; a client can use its absence to detect a
stale connection and reconnect.

## UI requests and responses

`request` shapes (each carries an `id`):

| method | fields |
| --- | --- |
| `confirm` | `title`, `message` |
| `select` | `title`, `options: string[]` |
| `input` | `title`, `placeholder?` |
| `editor` | `title`, `prefill?` |

Answer with one of:

```json
{ "confirmed": true }
{ "value": "PostgreSQL" }
{ "cancelled": true }
```

- `confirmed` — `confirm` only.
- `value` — `select` (must be one of `options`), `input`, or `editor`.
- `cancelled` — any method; resolves the request to its fallback (`false` for `confirm`, `undefined`
  otherwise).

A mismatched body is rejected with `400 invalid_ui_response`; `confirm` cannot take `value`, and a
`select` value outside `options` is invalid.

## Errors

| status | code | when |
| --- | --- | --- |
| `400` | `invalid_session_request` | Missing, blank, extra, or mistyped session body fields; no `workspaceId` on `GET /v1/sessions` when `requireWorkspaceIdForSessionList` is set |
| `400` | `invalid_message` | Blank or missing `message` |
| `400` | `invalid_ui_response` | Malformed or wrong-shape UI response |
| `404` | `workspace_not_found` | Unknown `workspaceId` |
| `404` | `persistent_session_not_found` | `resumeSessionId` has no persisted session |
| `404` | `session_not_found` | Unknown session on a session-scoped route |
| `404` | `ui_request_not_found` | Unknown `requestId` (or requested against the wrong session) |
| `404` | `turn_not_found` | Abort of an unknown or already-finished turn |
| `409` | `session_already_active` | Create/resume while the ID is active, activating, or disposing |
| `409` | `workspace_session_active` | Create/resume while the workspace already has an active session |
| `409` | `session_already_exists` | Persisted session with that ID already exists |
| `409` | `turn_in_progress` | Turn submitted while one is running |
| `500` | `session_creation_failed` / `session_disposal_failed` / `turn_abort_failed` / `ui_response_failed` | Internal failure |
| `500` | `session_list_failed` | Persisted session store scan failed on `GET /v1/sessions` |
