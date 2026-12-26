# @aclisp/dsagent-core

Reusable DSCode agent runtime for graphical clients, IDE integrations, and other headless hosts.

The package owns the same provider routing, tools, permissions, sessions, Skills, MCP, hooks,
checkpoints, and RPC behavior used by the `@aclisp/dsagent` terminal client. DeepSeek remains the
default; Codex, OpenAI, Anthropic, OpenRouter, Z.AI, Kimi, MiniMax, xAI, and OpenCode Zen Go are supported by the same
runtime.

The runtime uses Pi's native MCP, codemode, and tool-search extensions.
Default tools are `read`, `exec_command`, `write_stdin`, `apply_patch`, and `codemode`.
When network access and DeepSeek credentials are available, `web_search`, `web_image_search`, and
`web_fetch` are registered as deferred tools for every chat provider. They are not active by default.
Discover them with codemode's `searchTools()` or `describeTool()`. Native `tool_search` can
also load them as direct tools on demand. They use the configured DeepSeek service and normal
tool permissions; `--tools` selects initially active tools without disabling deferred calls,
and `--no-tools` disables them.
Disabled network access hides all three tools and blocks calls, including cached snapshot
reads. `--network`, full permissions, or a full-access sandbox enable network access.
Web and image searches default to 10 results and share the DeepSeek Search quota.
Both accept `ori_question` for the original question and `localization` for an optional IP address
to prioritize local results. Omit `localization` or pass an empty string for no location hint.
Image search returns links and source metadata without downloading images.
Only `tools.web_search()` supports saving full pages with `need_content: true`.
Fetch reads immutable, versioned Markdown snapshots by URL or
`snapshot_id`, with 1-based `offset`/`limit` pagination. `refresh: true` fetches a new
version without replacing historical snapshots. Snapshot files live in
`DSCODE_HOME/web-snapshots`; session entries contain only their metadata. Best-effort
startup cleanup removes files last modified more than 30 days ago, even if saved sessions
reference them. Set `web_snapshots.retention_days` in `DSCODE_HOME/config.json` to a
non-negative integer (`0` disables cleanup). Reads do not extend retention; missing
snapshots require the original URL with `refresh: true` to fetch a new version. Non-persistent
sessions keep snapshots in memory. All three tools return structured data to codemode.
Codemode's `searchTools()` and `describeTool()` discover MCP tools without changing
the model's active tool declarations. `tool_search` remains available through
`--tools` or server `exposure: "deferred"`, which activates it automatically.
Codemode runs in normal `on` mode with `models` disabled;
its nested tool calls retain DSCode permissions, sandboxing, and checkpoints.
Pi owns the MCP schema, discovery, OAuth, `/mcp`, and `dscode mcp` commands.
Global configuration is `DSCODE_HOME/mcp.json`; trusted projects use `.pi/mcp.json`.

The built-in extension reuses image uploads through DeepSeek's Files API for `deepseek-flash`
over `openai-responses` on the official endpoint. The session retains Pi's processed image bytes;
only outgoing image parts become `file_id` references. Reference metadata is saved in the session
and reused after reload, resume, or restart while valid for the same credentials. Remote files
expire after 24 hours. If DeepSeek identifies an invalid file ID, only that reference is cleared;
without an ID, all references used in that request are cleared. The upload batch has a 30-second
budget. Upload failure or timeout triggers a warning and a 60-second cooldown. Base64 fallback
is silent during cooldown unless an inline image exceeds 32 MiB or the request exceeds 48 MiB,
in which case DSCode stops the request and reports the limit.

```ts
import { createDSCodeRpcClient } from "@aclisp/dsagent-core/rpc";

const client = createDSCodeRpcClient({ cwd: "/path/to/project" });
await client.start();
client.onEvent((event) => console.log(event));
await client.prompt("Explain this repository");
```

Select another supported provider without changing the host integration:

```ts
const client = createDSCodeRpcClient({
  cwd: "/path/to/project",
  provider: "openai-codex",
  model: "gpt-6.1-terra",
});
```

Configuration and sessions use the same `~/.dscode` home as the terminal client. Applications can
use the exported credential and settings functions to build their own login interface without
showing a terminal prompt.

Storage follows the same split used by the Codex desktop architecture: JSONL transcripts remain
the durable source of truth, while `state.sqlite` indexes thread metadata and pin/archive state.
Transcripts are date-partitioned under `sessions/YYYY/MM/DD`; flat hard links preserve compatibility
with the current terminal resume implementation. Credentials use an injectable `CredentialStore`
with `auto`, `keyring`, and owner-only `file` modes. `auto` prefers existing file credentials and
never migrates them. New credentials use the OS keyring in desktop/interactive processes when enabled,
and the file in ordinary headless processes. Logout removes only the active stored credential.

For graphical authentication, use `saveProviderApiKey()` for API-key providers or pass UI callbacks
to `authenticateProvider()` for provider OAuth and API-key flows. No terminal rendering is required.

## Themes

The DSCode CLI defaults to `dscode-light/dscode-dark`, following the terminal's
appearance. These bundled themes preserve Pi 0.87.1's colors exactly; only their
names differ. Explicit selections, including `light/dark`, remain unchanged. Pi's current
`light`, `dark`, and `system` themes remain available in `/settings`.
