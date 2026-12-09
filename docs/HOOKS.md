# Hooks

[简体中文](HOOKS.zh-CN.md) · [CLI reference](CLI_REFERENCE.md)

Configure hooks in `$DSCODE_HOME/hooks.json` (default `~/.dscode/hooks.json`) or in a trusted
project's `.dscode/hooks.json`. Global hooks run before project hooks. Restart the session after
editing the configuration.

Each hook has a `command`, optional `args`, and optional `timeoutMs` (default 30 seconds).
Arguments support `{cwd}`, `{payload}` (event JSON), and `{tool}` (the tool name, when available).
Hooks run on the agent host with the current sandbox and network policy. The built-in hook runner
works in standalone, but the executable named by `command` must be available separately.

## Rewrite user input

`input` hooks receive `{ "event": "input", "text": "…" }` for human messages before skill or
template expansion, including queued messages in CLI and RPC. Extension-generated input and
commands handled directly by extensions bypass these hooks.

For example, set the following in `.dscode/hooks.json`:

```json
{
  "hooks": {
    "input": [
      { "command": "node", "args": ["{cwd}/append-input.cjs", "{payload}"] }
    ]
  }
}
```

Create `append-input.cjs` in the workspace:

```js
const { text } = JSON.parse(process.argv[2]);
process.stdout.write(`${text}\n\nPlease respond in Chinese.`);
```

Output the complete replacement as plain text; empty or whitespace-only output leaves the
text unchanged. Nonempty output is passed verbatim to subsequent hooks. Write diagnostics to
stderr. If a hook fails, times out, or returns truncated output, Pi reports the error and keeps
the input it received before the hook runner. Hooks cannot change attachments or delivery.

## Log tool calls

```json
{
  "hooks": {
    "afterTool": [
      { "command": "node", "args": ["{cwd}/log-tool.cjs", "{payload}"] }
    ]
  }
}
```

Create `log-tool.cjs` in the workspace:

```js
const fs = require("node:fs");
const event = JSON.parse(process.argv[2]);
fs.appendFileSync("tool-calls.jsonl", JSON.stringify({ timestamp: new Date().toISOString(), ...event }) + "\n");
```

Both `beforeTool` and `afterTool` receive `event`, `tool`, `toolCallId`, `input`, and an optional
`parentToolCallId` for nested calls. `afterTool` also receives `isError` but no result text, images,
or structured output. Pi validates arguments before `beforeTool`. If `beforeTool` fails, it blocks
the call; `afterTool` only runs for executed calls. **Tool arguments are not redacted or truncated.**
Protect the log, and choose a destination writable under the current sandbox.

## Notify when work settles

For example, play a sound on macOS:

```json
{
  "hooks": {
    "completed": [
      { "command": "/usr/bin/afplay", "args": ["/System/Library/Sounds/Glass.aiff"] }
    ]
  }
}
```

`completed` runs once after a round of automatic work stops, including retries, compaction recovery,
and queued continuations. It fires on both success and final failure, but not when the user aborts.
Its payload is only `{ "event": "completed" }`, with no input, output, or result classification.

## Notify while a UI prompt is waiting

Use `uiPromptStart` to show a reminder and `uiPromptEnd` to clear it. For example, wire both to the
same executable:

```json
{
  "hooks": {
    "uiPromptStart": [
      { "command": "/path/to/reminder", "args": ["show", "{cwd}", "{payload}"] }
    ],
    "uiPromptEnd": [
      { "command": "/path/to/reminder", "args": ["clear", "{cwd}", "{payload}"] }
    ]
  }
}
```

The payload contains `event`, a `promptId`, `kind` (`confirm`, `select`, `input`, `editor`, or
`custom`), `mode` (`tui`, `rpc`, `json`, or `print`), and an optional `title`. Use `promptId` as
the reminder key, not `{cwd}` or the title. Overlapping dialogs share one start/end pair.

Hooks cover blocking prompts after session start, not initial project-trust dialogs or waits on
subprocess stdin. They execute on the agent host, not a remote browser or RPC client. A script
can check `mode` to limit notifications to the TUI.

The end event means waiting ended, **not** that the user approved. Hook output does not answer
the dialog and failures do not block or reject it. Start/end commands are serialized per session
and do not get cancelled with the turn. Cleanup is not guaranteed after exit or a crash; make it
idempotent.
