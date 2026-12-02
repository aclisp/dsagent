# CLI & Runtime Reference

## WeChat channel login

Run `dscode channels login wechat` to display the QR code and enter phone verification digits when requested.
The binding is stored under the current `DSCODE_HOME`; restart the server to enable it.
In Docker, run `docker compose exec -it dscode dscode channels login wechat` in the service container.
Saved bindings auto-enable on server startup; `IM_WECHAT_ENABLED=false` disables them.
Options: `--qr-output /absolute/path/to/new-file.png` (must not already exist) and `--timeout 480`.
Use `dscode channels --license` for upstream attribution. See the [channel guide](../packages/wechat/README.md).

## Terminal app

Requirements: Node.js 26.x and Git; source builds also need pnpm 12.x. DSCode also uses `rg`.

On Unix, host commands use a non-empty `$SHELL`, otherwise `/bin/bash`, then an executable `bash`
on PATH, and finally `/bin/sh`. A configured `$SHELL` is used explicitly; an invalid value produces
a launch error instead of silently selecting another shell. Host and macOS Seatbelt commands run
with `-c`, so login-shell startup files are not reloaded for each command. Exported SDK variables
and PATH entries already inherited by DSCode remain available. Initialize required SDK environments
before starting DSCode. Docker commands use `/bin/sh -c` inside the container rather than a host
shell path.

Windows host commands use PowerShell. Discovery prefers `DSCODE_SHELL`, then `pwsh.exe` on PATH,
then `%ProgramFiles%\PowerShell\7\pwsh.exe`. If PowerShell 7 is unavailable, host execution tries
`powershell.exe` on PATH, then `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`
(`WINDIR` is also accepted when `SystemRoot` is unset). Host `DSCODE_SHELL` overrides pass through
unchanged after trimming surrounding whitespace, preserving bare names and relative or extensionless
paths for process creation to resolve. Automatic discovery reports a clear error if no executable
is found. The native Windows sandbox validates its override and requires
PowerShell 7 and never falls back to Windows PowerShell. Both paths share best-effort UTF-8 console
output setup and disable profile loading, while retaining their existing backend-specific flags.

The default engineering system prompt reports the selected shell alongside the command
backend, such as `on the host (shell: pwsh.exe)` or `in Docker workspace-write (shell: /bin/sh)`.

Start DSCode from a local source checkout:

```bash
dscode -C /path/to/project
```

On a fresh installation, enter `/login` in the TUI and choose a provider. DSCode completes
authentication and selects that provider's default model. DeepSeek remains the default for
non-interactive commands and explicit provider-free configuration.

| Provider | ID | Authentication |
| --- | --- | --- |
| DeepSeek | `deepseek` | API key |
| OpenAI Codex | `openai-codex` | Eligible ChatGPT plan (legacy provider) |
| OpenAI | `openai` | ChatGPT account or API key |
| Anthropic | `anthropic` | Claude account or API key |
| OpenRouter | `openrouter` | OpenRouter account or API key |
| Z.AI Coding Plan | `zai` | API key |
| Kimi For Coding | `kimi-coding` | Kimi Code account or API key |
| MiniMax | `minimax` | API key |
| xAI / Grok | `xai` | Grok/X account or API key |
| OpenCode Zen Go | `opencode-go` | API key |

The aliases `kimi` and `grok` are accepted by `/login` and `--provider`.

Pi 1.3.0 uses OpenAI Chat Completions for `kimi-coding` at
`https://api.kimi.com/coding/v1`. Custom `kimi-coding` base URLs in `models.json`
must include `/v1` and support that protocol.

Reasoning effort for a new session resolves in this order: CLI `--effort` / `--thinking`
(the last flag wins), `DSCODE_EFFORT`, `modelThinkingLevels["provider/modelId"]`,
`defaultThinkingLevel`, then the provider default (DeepSeek `max`, other providers `medium`).
Settings live in `~/.dscode/settings.json` or `$DSCODE_HOME/settings.json`; trusted project
settings follow Pi's normal merging rules. Resumed sessions retain their saved effort
ahead of settings and provider defaults; CLI and environment overrides still take precedence.
CLI children follow the same rules and do not implicitly inherit the parent's live effort.

When configuring DeepSeek, DSCode masks the API key, then offers an optional API base URL. Press Enter to use
`https://api.deepseek.com`, or enter a DeepSeek/OpenAI-compatible gateway URL. The endpoint is stored in `~/.dscode/config.json` with `0600`
permissions. Resolution order is `--base-url`, `DEEPSEEK_BASE_URL`, saved config, then the official
DeepSeek URL. To avoid storing a key:

```bash
export DEEPSEEK_API_KEY="sk-..."
export DEEPSEEK_BASE_URL="https://api.deepseek.com"
dscode -C /path/to/project
```

You can also authenticate before opening the TUI:

```bash
dscode login deepseek      # DeepSeek API key
dscode login openai-codex  # browser OAuth; ChatGPT plan limits (legacy provider)
dscode login openai        # ChatGPT account (browser OAuth) or OpenAI API key
dscode login anthropic     # Claude account or Anthropic API key
dscode login openrouter    # OpenRouter account or API key
dscode login opencode-go   # OpenCode Zen Go API key
```

The selected provider and model are saved for later runs. Override them at any time:

```bash
dscode --provider openai-codex --model gpt-6.1-terra -C /path/to/project
dscode --provider deepseek --model deepseek-flash -C /path/to/project
```

DSCode stores its global files under `~/.dscode` by default:

```text
~/.dscode/settings.json    TUI and runtime preferences
~/.dscode/config.json      DSCode storage policy and DeepSeek endpoint
~/.dscode/auth.json        Credentials stored in this home (owner-only)
~/.dscode/credential-metadata.json  Non-secret keyring index
~/.dscode/state.sqlite     Thread metadata and desktop runtime state
~/.dscode/skills/          Global skills
~/.dscode/extensions/      Global extensions
~/.dscode/mcp.json         Global MCP servers
~/.dscode/hooks.json       Global hooks
~/.dscode/sessions/YYYY/MM/DD/  JSONL session transcripts
~/.dscode/archived_sessions/   Archived transcripts
```

The flat `sessions/*.jsonl` names are hard-link compatibility entries for the current terminal
runtime; each points to the same inode as its date-partitioned transcript and does not duplicate
content. JSONL is the transcript source of truth. SQLite contains only searchable thread metadata,
pin/archive state, and file fingerprints.

Credential, history, and snapshot retention settings can be configured in `~/.dscode/config.json`:

```json
{
  "cli_auth_credentials_store": "auto",
  "history": { "persistence": "save-all" },
  "web_snapshots": { "retention_days": 30 }
}
```

The default credential mode is `auto`. Existing credentials stay where they are; if both stores have
the same provider, this home's `auth.json` wins. New logins use the system keyring when enabled;
headless sessions normally use the file. A locked keyring does not trigger a write to disk.
`dscode logout` removes only the selected stored credential. `file` and `keyring` use only that store;
standalone always uses `file`. System keyring entries are shared by provider
across `DSCODE_HOME` and `--agent-dir` selections. To keep stored credentials separate, set
`"cli_auth_credentials_store": "file"` in each isolated home's `config.json` before signing in.
This keeps credentials in that home's `auth.json` without reading or updating the shared keyring.

Set history persistence to `none` to run new sessions without writing transcripts.
`DSCODE_SQLITE_HOME` relocates only SQLite state.

DSCode fills missing preferences in `~/.dscode/settings.json` on startup and preserves
existing explicit values. TUI defaults are `hideThinkingBlock: true`, `tuiMode: "fullscreen"`,
`fullscreenExitOutput: "transcript"`, and `fullscreenScrollbar: "hidden"`. Change them in
`/settings` or the settings file; an explicit `--tui-mode` selection takes precedence.

In fullscreen mode, completed execution segments automatically fold their intermediate
messages and tool calls under a clickable `Worked for 3m 13s` row. The user message and
final answer text stay visible; thinking from the final message belongs to the folded
process as well. Click the row to reveal the process, then click individual
tools to expand their output. `Alt+O` toggles all process rows: if any are folded,
it opens all; otherwise it closes all. Closing the process also closes all tool outputs;
`Ctrl+O` affects only tools in visible segments: if any are collapsed, it expands all
visible tools; otherwise it collapses them. Failed, interrupted, or incomplete
segments stay flat. Restored history starts folded, without saving expansion state.
Elapsed time includes model requests, tools, confirmation waits, and retries, using
the existing user and final-answer entry timestamps. Fullscreen search covers expanded
content; exports retain the full session. Regular mode and exit transcripts remain flat.

When `cacheWarming` is unset in `~/.dscode/settings.json`, Pi defaults to `idle`: it may resend
the last request to the provider to refresh an eligible prompt cache during a run and for up to
30 minutes between runs. Refreshes can incur charges. Use `"streaming"` to limit refreshes to
active runs, or `"off"` to disable them. Existing settings are preserved. `/status` includes
cache-warming usage and estimated cost.

Set `DSCODE_HOME` to relocate the directory, or use `dscode --agent-dir <dir>` to override it for
one invocation. Relative `--agent-dir` paths are resolved from the directory where you launch
DSCode, not the directory specified by `-C`.
Use `DSCODE_SESSIONS_DIR` to relocate only session history. DSCode does not use an inherited
`PI_CODING_AGENT_DIR` to select its home directory. Project skills should use the portable
`.agents/skills/` convention.

Use the exit hint to resume a TUI session manually. The command includes the workspace, so you
can run it from a different directory. Terminal-driven automatic resume (OSC 7577) is not enabled
in DSCode.

## Default runtime

Fresh installations use:

```text
model       deepseek-flash
transport   responses
thinking    max
permission  auto
sandbox     workspace-write
network     blocked
```

CLI and Web use the same default tools: `read,exec_command,write_stdin,apply_patch,codemode`.

`exec_command` attaches stdin to a null device by default. Set `stdin_open: true` when
launching a command that needs later input through `write_stdin`; this opens a pipe,
not a terminal. Polling and termination work in either mode. Writing characters to
closed stdin returns an error; sending EOF to already-closed stdin is harmless.
Shell pipelines and input redirections still provide their own input normally.

With DeepSeek credentials configured and network access enabled, `web_search` and `web_fetch` are
registered as deferred tools for all chat providers. They are not active by default, and their
definitions are not inlined in codemode's description. Use codemode's `searchTools()` or
`describeTool()` to discover them, then call `tools.web_search()` or `tools.web_fetch()`.
Native `tool_search` can also load them as direct tools on demand. They use the configured
DeepSeek base URL and credentials; proxies must support `/v1/tools/search` and `/v1/tools/fetch`.
`--tools` selects initially active tools; deferred web tools remain callable through codemode.
`--no-tools` disables them; `--no-mcp` does not affect these native tools.

Every search is fresh and returns five results by default. Optional parameters are
`count` (1–50), `ori_question` (up to 128 Unicode characters), `localization` (an IP
address used to prioritize localized results), and `need_content` (default `false`).
Omit `localization` or pass an empty string to leave the location hint unspecified.
Queries support `site:domain` (join sites with `OR`), `-site:domain`, `-word`,
`-"phrase"`, `"exact phrase"`, `lang:zh,en`, and `after:`/`before:` (`YYYY` or
`YYYY-MM-DD`). Results preserve server order, summaries, URLs, dates, and scores.
With `need_content: true`, available full pages are saved as snapshots rather than
included in the search output.

`web_fetch` accepts exactly one of `url` or `snapshot_id`. Read pages with 1-based
`offset` and `limit`: 200 display lines by default, at most 50 KiB per result.
Long lines wrap at 4000 Unicode characters for display; original Markdown stays
unchanged. Results include `snapshot_id` and `next_offset`. URL reads reuse the
latest session snapshot; `refresh: true` creates a new immutable version. Reading
an ID never makes a network request or resolves credentials again.

Full pages are stored in `$DSCODE_HOME/web-snapshots/`; only metadata is appended
to sessions, allowing resume and fork to read retained versions. At startup, best-effort
cleanup deletes snapshot files last modified more than 30 days ago, including files
referenced by saved sessions. Configure `web_snapshots.retention_days` in
`~/.dscode/config.json` with a non-negative integer; `0` disables cleanup. Reads do not
extend retention. Missing snapshots return an error; use the original URL with
`refresh: true` to fetch a new version, which may differ from the historical page. Non-persistent
sessions (`--no-session`) keep full pages in memory. Both tools follow normal
`auto` / `ask` / `full` permissions. Disabling network access hides and blocks both
tools, including cached snapshot reads. `--network`, full permissions, or the
`danger-full-access` sandbox enable network access. A scoped command-network grant
does not enable web tools.
Fetch failures do not fall back to local HTTP requests. Search and Fetch are
billed by DeepSeek per request, and returned text also consumes model context;
see the [DeepSeek Search / Fetch guide](https://api-docs.deepseek.com/guides/search/).

CLI and Web/HTTP agents can start ordinary DSCode CLI children through `exec_command`
and collect their output with `write_stdin`. Direct `dscode ...` invocations use a fixed
installed CLI entrypoint with model credentials preserved; they do not use PATH lookup
or the parent's command sandbox. The child controls its own model, thinking level,
permissions, command sandbox, and command-network access through normal CLI flags and
defaults. No parent permission ceiling or extra approval flow is added. Provider calls
work even when the parent's shell-command network access is blocked. Container and
other external OS restrictions still apply.
Launching `dscode` is classified as a dangerous command and uses the parent's existing
command approval flow (`auto` requires approval; `full` allows it). Standalone help and
version invocations are exempt.

### Background CLI children

On Windows, managed commands accept the bare names `dscode` and `dscode.exe`
case-insensitively; both use the fixed installation entrypoint and the same approval
and child-depth rules. Windows path arguments keep their backslashes, including UNC
paths and trailing backslashes inside quotes. Single/double quotes support PowerShell's
doubled quote characters, and backticks can escape literal punctuation/spaces. Variables
remain literal inside quotes; command substitution, chaining, pipelines, redirects, and
control/Unicode escape expressions are rejected. Unix quoting is unchanged.

The [dscode-delegate skill](../deploy/default-skills/dscode-delegate/SKILL.md) provides
on-demand delegation guidance. Docker seeds it alongside `dscode-vision`. For ordinary
CLI and standalone installations, manually copy the entire `dscode-delegate` directory
from `deploy/default-skills/` into `~/.dscode/skills/` (or `$DSCODE_HOME/skills/`). The skill
is discoverable automatically; launch instructions are not included in the core prompts.

Give each child a self-contained task: it starts a fresh conversation unless you select
an existing session. Children can edit, run commands and tests, and use MCP/extensions.
The managed DSCode child depth limit is one, matching the original `delegate`: a parent
can launch multiple children, but children cannot launch another DSCode child through
`exec_command`, even with full permissions. The default working directory is shared with the parent;
coordinate edits or explicitly create a Git worktree for overlapping work. Model and
thinking choices use `--provider`, `--model`, and `--effort`. Specify permission and
sandbox flags explicitly when reproducibility matters. `--no-session` is recommended
for disposable children.

Launch through the existing tool:

```json
{"cmd":"dscode --no-session --permission auto --sandbox workspace-write -p 'Implement and verify the assigned task'","yield_time_ms":0,"timeout_ms":0}
```

With stdin closed by default, the print task starts without a separate EOF call.
To supply additional context over stdin, launch with `stdin_open: true`, write `chars`
through `write_stdin`, then send `eof: true`; print mode waits until EOF in this case.
If the child is still running, the tool returns a `process_id`. The parent can do
independent work and call `write_stdin` without `chars` to collect new output. Collect
all child results and inspect their changes before concluding. Print mode rejects
operations requiring an interactive approval UI; a child should report unfinished work
and the blocked operation rather than silently treating it as complete.

`timeout_ms: 0` disables the process deadline for any managed command. Omission keeps
the 120000 ms default; positive deadlines are 1000–600000 ms. `yield_time_ms` only controls
how long a tool call waits, independently of the process lifetime.
Use `write_stdin` with `terminate: true` to stop a child. Session shutdown terminates
remaining managed processes; print-mode parents must collect results before exiting.

### RPC children and approvals

Use `dscode --mode rpc --no-session` for follow-up interaction and approval dialogs.
Explicitly keep stdin open at launch:

```json
{"cmd":"dscode --mode rpc --no-session","stdin_open":true,"yield_time_ms":0,"timeout_ms":0}
```

Send one JSON record per line through `write_stdin`:

```json
{"type":"prompt","message":"Implement and verify the assigned task"}
```

Append an actual newline to each stdin record. Poll output for `extension_ui_request`
records. Obtain the user's decision, then reply with the matching request ID:

```json
{"type":"extension_ui_response","id":"request-id","confirmed":true}
```

For `select` requests, send `value` with the selected option; cancellation uses
`cancelled: true`. Do not automatically approve requests. A successful `prompt` response
only acknowledges acceptance: consume the final assistant result and wait for
`agent_settled` before concluding, then send EOF to close the RPC child. RPC processes
remain alive between tasks, and output is bounded, so poll regularly. The parent handles
protocol requests explicitly; child dialogs are not automatically forwarded into the
Web UI's native approval dialogs.


MCP uses Pi's native implementation and schema. Global configuration is
`DSCODE_HOME/mcp.json` (default `~/.dscode/mcp.json`); trusted projects use `.pi/mcp.json`.
Disable a server with `enabled: false`. The default `exposure: "codemode"` makes tools
callable from scripts. Codemode's `searchTools()` and `describeTool()` discover tools
without changing the model's active tool declarations. `tool_search` is optional:
include it in `--tools` or use server `exposure: "deferred"`, which activates it
automatically and loads matches for direct model calls. `exposure: "direct"` advertises
every server tool. `--tools` selects the initial active set; `--no-mcp` skips MCP,
and `--no-tools` disables all tools.

Pi supplies `/mcp` and `dscode mcp add|remove|list|login|logout`, including native OAuth
and reconnection controls. CLI MCP management needs no model login. Use `-l` with
`dscode mcp add` or `remove` for project `.pi/mcp.json`. For example:

```bash
dscode mcp add local -l -- node /path/to/server.mjs
dscode mcp list --json
```

Server-defined MCP tools require approval in `auto`/`ask`; `full` permits
them without confirmation. The dialog shows the server namespace, tool, description,
arguments, and `readOnlyHint` as true, false, or not provided. This hint comes from
the server and does not automatically grant approval. Choose **Allow once**,
**Allow this tool for this session**, **Allow all tools from this server for this session**,
or **Deny**. Tool and server grants cover future calls with any arguments, including
calls nested in codemode. `/permissions` lists grants. Use
`/permissions revoke-mcp <tool-or-server-namespace>` to revoke a listed grant, or
`/permissions revoke-mcp all` to clear them all. Revoking a server namespace also
clears individual grants for its tools. Grants reset when starting, resuming, or
forking a session, and on reload or exit.
The standard `list_mcp_resources`, `list_mcp_resource_templates`,
and `read_mcp_resource` helpers are read-only and run without approval in every mode.
Calls requiring approval are rejected without an interactive UI.
Codemode's nested calls pass through the same permissions; `exec_command` keeps its
sandbox and `apply_patch` keeps checkpoints and `/undo`. Codemode runs in normal
`on` mode with direct model/classifier/image APIs (`models`) disabled.

## Everyday commands

```bash
# Start a new session
dscode -C ./my-project

# Continue or select a previous session
dscode -C ./my-project --continue
dscode -C ./my-project --resume

# One-shot output, JSONL automation, or IDE RPC
dscode -C ./my-project -p "Explain the authentication flow"
dscode -C ./my-project --mode json -p "Fix lint errors and run tests"
dscode -C ./my-project --mode rpc

# Inspect a screenshot with a vision-capable model
dscode --provider openai-codex @screenshot.png "Explain this error"
```

Inside the TUI, paste a PNG, JPEG, GIF, or WebP image and add your question. DSCode immediately replaces
the terminal's local path with an `[Image #N]` marker, attaches the image bytes to the message, and
supports up to eight images of 20 MB each per turn.

Inside the TUI:

| Command | Purpose |
| --- | --- |
| `/permissions` | Show or change `ask`, `auto`, or `full` access; list MCP session grants |
| `/permissions revoke-mcp <tool-or-server-namespace\|all>` | Revoke MCP session grants |
| `/status` | Show model, context, cache hits, tokens, cost, and session details |
| `/diff` | Inspect the current patch transcript |
| `/checkpoints [all]` | List the last turn's checkpoints, or the current branch's full history with `all` |
| `/undo` | Restore the latest checkpoint that has not been undone |
| `/new` / `/clear` | Clear the current context and start a new session (aliases) |
| `/resume` / `/fork` / `/tree` | Navigate tree-shaped local sessions |
| `/compact` | Compact older context while preserving current work |
| `/jobs` | Inspect reconnectable background commands |
| `/mcp` / `/doctor` | Inspect integrations and runtime health |
| `/login [provider]` | Choose and authenticate a supported model provider |
| `/model` | Select a configured model; the choice is saved |
| `/effort ...` | Change the active model's reasoning effort |
| `/web [--host <address>] [--port <port>] [--url <origin>]` | Continue the current TUI conversation in a browser; show its private URL and QR code |
| `/web status` | Show the browser URL and Scheduler/IM state of the TUI-owned service |
| `/tui` | Stop Web and resume its conversation, retaining the TUI's current runtime settings |

Type `/` for all commands and `/hotkeys` for keyboard shortcuts.

Use `/web` when leaving the computer and `/tui` when returning. Web starts from the
current saved conversation and branch, with a one-time copy of the TUI's current
model, Thinking, permissions, sandbox/network policy, and active tools. `/tui`
loads the Web conversation while keeping the TUI's own current settings. The two
interfaces do not synchronize live. The reminder above the editor stays visible
while Web is running; run `/tui` before continuing in the TUI.

If the conversation has a name (set with `/name`), `/web` uses it as the chat
display name when it starts. Unnamed conversations use `Steve Code`.
In this Web handoff, `/clear` starts a new conversation with the same explicit
name, even if you run `/tui` before sending another message.

Press Enter after `/web` to start with defaults, or type a space to see the
options. Use Tab to select an option, then start typing its value to see matching
workspace, global, and built-in values in that order, without duplicates.
An automatically derived browser origin is not offered as an explicit `--url`
value. Type a space and `-` to see the remaining options.

Fresh configuration listens on `127.0.0.1:8899`. To connect a phone on the same LAN:

```text
/web --host 0.0.0.0 --url http://192.168.1.20:8899
```

Replace the example address with the host's LAN address. For a cloud host behind
an existing HTTPS reverse proxy, use `/web --url https://agent.example.com` and
configure its listener with `--host` and `--port` as needed. A wildcard host needs
an explicit browser origin. After a successful start, `/web` remembers only flags
you supplied, in `web.workspaces` in `$DSCODE_HOME/config.json` (or
`DSCODE_CONFIG_PATH`), keyed by canonical workspace path. Flags override remembered
values, which override the global `web.host`, `web.port`, and `web.url` defaults.
Remembered values survive TUI restarts; remove the workspace's `host`, `port`, or
`url` fields to restore the corresponding defaults, but keep `id` to preserve the
link credential. Without a `url`, the browser origin comes from the host and port.
With the same origin, the workspace keeps its private URL across handoffs and TUI
restarts: refresh the saved browser page after `/web` to open the current TUI conversation. `/tui` stops
access until Web is started again. Keep the URL private; `/web status` shows the
active URL. HTTPS uses the external proxy.

Handoffs require idle agents and no running `/jobs`. Non-persistent sessions
cannot be handed off. The service belongs to the TUI process, so keep that process
alive (for example in `tmux` over SSH). Host sleep interrupts browser access;
DSCode follows the operating system's power settings.

`/web` starts the workspace scheduler and configured WeCom/WeChat channels. WeCom
uses inherited `IM_WECOM_*` variables; WeChat reads the same `DSCODE_HOME` binding.
All enabled workspace tasks run in the current Web conversation, with no catch-up
of missed occurrences. Browser task results stay in Web; IM tasks return to their
originating conversation. Task management uses the bundled `scheduled-tasks` skill: the
initial prompt contains metadata and instructions are read on demand. Existing same-name
skills take precedence; `--no-skills` disables automatic discovery, while explicit
`--skill` paths stay available. Browser requests use browser approvals. IM and scheduled
work reject new approvals and cancel other interactive requests, listing unperformed
operations in the result. `/tui` stops all components and can interrupt unfinished IM delivery.

Local initialization or ownership conflicts roll back startup; authentication happens
in the background. Later channel faults are isolated and shown by `/web status`.
New-version CLI and Server processes sharing the local coordination directory reject
duplicate workspace/account consumers. Crash-abandoned locks expire after 30 seconds;
isolated containers and different machines are separate deployments. See
[ADR-0007](decisions/0007-tui-web-session-handoff.md) and
[ADR-0009](decisions/0009-web-background-services.md).

`apply_patch` has fixed UTF-8 content limits: 1 MiB of patch input, 10 MiB per original or resulting
file, and 50 MiB combined original snapshots plus planned writes per patch. Intermediate writes in
move chains count toward the total; coalesced ordinary updates count only their retained version.
Planned content is checked before the first write. Checkpoint reads and `/undo` use the same bounded
file reads and content budget; `/undo --force` only bypasses content conflicts, not capacity limits.
File/total-limit errors identify the path, observed byte count, and applicable limit; input-limit
errors identify the input byte count and limit. Oversized older checkpoints can also be rejected.
These are content budgets rather than a process memory ceiling, and have no configuration override.

`apply_patch` accepts cancellation during preparation, including before snapshots and file reads.
The final cancellation check is immediately before its first mutating filesystem operation
(directory creation, deletion, or writing). Once that operation starts, cancellation does not
interrupt the remaining patch, after snapshots, or checkpoint persistence, so successful patches
remain undoable. Filesystem and checkpoint failures still use the normal error reporting.

Each CLI or Web session allows at most 64 running managed jobs. At capacity, new
launches are rejected before a process is started; existing jobs continue running.
Use `/jobs` to inspect them, then wait for a job to finish or use `write_stdin` with
`terminate: true` to stop one. A yielded job still occupies a slot until it closes.

Completed managed processes are removed as soon as `exec_command` or `write_stdin`
returns their final result. Background processes that finish between reads retain
their output and exit status until the next `write_stdin` call. Each CLI or Web
session retains at most 100 such unread completed records. When that
limit is exceeded, the earliest-completed record is removed, including any unread
output; later `write_stdin` calls for that ID return `Unknown process`. Running
processes are never evicted by this limit. `/jobs` keeps showing both running and
retained completed records.

### Internal latency diagnostics

On Node.js, `/x-metrics` reports the latest user message's initial LLM call up to
the first non-empty thinking, text, or tool-call content. It works through the
existing TUI, RPC, and Web notification output without making a model request or
adding the report to model context. Tool continuations and compaction calls are
excluded. Reports are session-local, kept in memory, and cleared on session
replacement, reload, or process restart.

The report includes overall time to first content and separate attempts for
provider and agent retries. For observable HTTP requests, it records these phases:

| Phase | Measurement |
| --- | --- |
| `request_preparation` | Initial model-turn preparation through creation of the HTTP request |
| `connection_setup` | HTTP request creation through availability of a writable connection, including pool waits, DNS, TCP, and TLS |
| `request_upload` | Start of HTTP headers/body writes through local socket write completion |
| `first_content_wait` | Local socket write completion through the first non-empty model content |

DeepSeek Flash with `openai-responses` on Node.js supports all four phases. Other
providers and transports retain overall first-content latency, but phases that
cannot be observed are marked `unavailable`. Retry gaps are shown separately; a
retry's preparation is unavailable when its start cannot be observed. Connection
reuse and actual request-body byte counts are included when observable.

Socket write completion does not mean the provider has received or acknowledged
the request. First-content waiting includes remaining network transit, proxies,
and provider processing, and cannot isolate provider queueing from prefill.
No prompts, response content, credentials, or HTTP headers are retained. Bun
standalone measurement is not supported.

## Safety model

Permissions decide when DSCode asks. The sandbox decides what a command can actually access.

| Mode | Behavior |
| --- | --- |
| `ask` | Commands, writes, delegation, and MCP require approval |
| `auto` | Routine workspace work runs automatically; destructive commands, network, host access, and external MCP remain gated |
| `full` | Trusted mode with unrestricted host filesystem and network access |

Destructive approval follows the actual execution backend: Docker uses POSIX syntax,
including on Windows; Windows host/native-sandbox commands use PowerShell. Switching
shell syntax after access escalation triggers reassessment before the retry runs.
The PowerShell literal classifier recognizes common deletion aliases, file clearing/overwrites, process/service stops,
power and disk operations, module-qualified names, pipelines, supported executable blocks,
and literal PowerShell wrapper payloads. Comments and quoted data do not count as commands.
`Remove-Item`/`Clear-Item` with explicit session-provider targets (`Env:`, `Variable:`,
`Alias:`, `Function:`) run automatically, including name expansion after the fixed
provider prefix (`Remove-Item "env:$v"`) and comma lists of explicit session paths.
Unknown targets, file/registry targets, splats, and computed arrays retain approval.
Known cmdlets with explicit `-WhatIf`/`-WhatIf:$true` previews (also `-wi`), and
`Out-File -NoClobber`/`-NoOverwrite`, are exempt from destructive
approval; disabled/dynamic switches, quoted flag-like operands, and flags after `--` are
not exemptions. Overwriting redirects are checked independently.
Runtime code invocation and uninspectable PowerShell script launches
require approval. This is a bounded heuristic, not a security boundary; custom aliases,
function definitions, and arbitrary interpreter code are not evaluated. `ask` still
requires approval for every command, and `full` retains its existing behavior.

The default command boundary is `workspace-write` with no network. When a command needs network or host
access, the TUI offers **Allow once**, **Allow this command for this session**, or **Deny**, then retries
an approved command with the smallest applicable access. Use `--network` to pre-authorize network for a
run; use `--permission full` only in a trusted workspace. `dscode -y` is the explicit YOLO shortcut: it
trusts project resources for that run, skips tool approvals, disables the sandbox, and enables network.

macOS uses Seatbelt. Linux and Windows use a configured Docker sandbox:

```bash
export DSCODE_SANDBOX_IMAGE="your-reviewed-image:tag"
dscode -C ./project --sandbox workspace-write
```

If no sandbox backend is available, DSCode fails closed rather than silently executing on the host.

## DeepSeek-specific behavior

- The Responses API is stateless; DSCode replays messages, reasoning items, and tool results from the
  local session tree.
- The adapter removes unsupported OpenAI storage, cache-retention, and include fields.
- Official DeepSeek `deepseek-flash` requests using `openai-responses` automatically upload inline
  images through the Files API and reuse `file_id` references. This applies to user attachments and
  tool images in TUI, RPC, and Web. Pi's processed image bytes remain in the local session; only the
  outbound request changes. Custom gateways and other models/transports retain their normal behavior.
- File reference metadata is saved in the session and reused after reload, resume, or restart
  while valid for the same credentials. Non-persistent sessions keep references in memory only.
  Remote files expire after 24 hours; images near expiry are reuploaded.
  Uploads share a 15-second batch budget with at most two in flight. Failed or
  timed-out images fall back to Base64, with at most one failure warning per user request and a
  60-second upload cooldown. Cooldown fallbacks are silent; a failed upload retry can warn again.
  Already uploaded images can still be reused. User cancellation aborts uploads.
- An explicit invalid/expired file-reference error records the invalidation in the session, clears
  the affected request's cached references,
  and asks you to retry; DSCode does not automatically replay the LLM request. For the initial call
  measured by `/x-metrics`, Files API time is part of `request_preparation`; `request_bytes` and
  `request_upload` describe only the final LLM request, and total first-content latency includes preparation.
- Sampling parameters are preserved: DeepSeek uses `top_p` in thinking mode and `temperature` otherwise.
  Thinking supports `low`, `high`, and `max` effort selection.
- `apply_patch` uses a schema-based function tool with an `input` string for every provider.
- Prompt and tool ordering remain stable so DeepSeek's automatic prefix cache has useful prefixes.

These transformations run only when the active provider is `deepseek`; other providers use their
native runtime implementations. Provider API keys are stripped from commands, hooks, and stdio MCP
server environments. Explicit MCP server `env` values can supply credentials.

## Extensibility and automation

- Hierarchical `AGENTS.md` and `CLAUDE.md` project instructions
- User and project Agent Skills
- Trusted-project hooks and MCP servers
- Reconnectable background commands
- JSONL output for CI and a full stdin/stdout RPC mode
- Reusable `@aclisp/dsagent-core` package with a bundled headless RPC worker
- VS Code extension in [editors/vscode](../editors/vscode/README.md)
- Run project compiler and language checks through `exec_command`

### Input hooks

The built-in hook runner supports `hooks.input` in `~/.dscode/hooks.json` and trusted-project
`.dscode/hooks.json`, including in the standalone CLI. Global hooks run before project hooks.
For example, configure a project-local script:

```json
{
  "hooks": {
    "input": [
      {
        "command": "node",
        "args": ["{cwd}/append-input.cjs", "{payload}"]
      }
    ]
  }
}
```

Create `append-input.cjs` in the project directory:

```js
const input = JSON.parse(process.argv[2]);
process.stdout.write(`${input.text}\n\nPlease respond in Chinese.`);
```

`{payload}` contains only `event: "input"` and `text`. Write the complete replacement message as
plain text to stdout; empty or whitespace-only output leaves the text unchanged. Nonempty output
is preserved exactly, including whitespace, and later hooks receive the updated text. Write
diagnostics to stderr.

DSCode applies these hooks to human input from the CLI and RPC, including queued messages, before
skill/template expansion. Extension-generated input and commands handled directly by extensions
bypass them. Attachments and delivery behavior remain controlled by DSCode/Pi; hooks can only
replace text. Failed, timed-out, or truncated responses raise an extension error; Pi continues
with the input received by this handler, without applying partial replacements.
Hooks use the current sandbox/network access and require an external executable even in standalone
builds. Restart the session after editing hook configuration.

### Tool call logging hooks

Configure `hooks.afterTool` in `~/.dscode/hooks.json` or a trusted project's `.dscode/hooks.json`
to log the tool name, arguments, and error status. For example:

```json
{
  "hooks": {
    "afterTool": [
      {
        "command": "node",
        "args": ["{cwd}/log-tool.cjs", "{payload}"]
      }
    ]
  }
}
```

Create `log-tool.cjs` in the project directory:

```js
const fs = require("node:fs");
const payload = JSON.parse(process.argv[2]);
fs.appendFileSync("tool-calls.jsonl", JSON.stringify({
  timestamp: new Date().toISOString(),
  ...payload,
}) + "\n");
```

The `afterTool` payload contains `event: "afterTool"`, `tool`, `toolCallId`, `input`, and
`isError`. Nested calls also include `parentToolCallId`, so concurrent and nested calls can be
correlated. Tool result text, images, details, and structured content are never included in
these payloads. Arguments are passed as provided by Pi, without redaction or truncation.

To also record calls before execution, configure `hooks.beforeTool` with the same command.
Its payload contains `event: "beforeTool"`, `tool`, `toolCallId`, `input`, and an optional
`parentToolCallId`; error status is only available in `afterTool`. Pi validates arguments before
`beforeTool` and emits `afterTool` for executed calls, so unknown tools, argument validation
failures, and calls blocked before execution do not produce an `afterTool` record.

Global hooks run before trusted-project hooks under the current sandbox/network permissions.
The log path must be writable under those permissions. Hook commands require an external
executable, including in standalone builds. Restart the session after editing hook configuration.

### Work completion hooks

Use `hooks.completed` to run a notification command once the submitted work has stopped
running automatically and the user can return to inspect the result. Both normal completion
and final failure trigger a notification. For example, play a sound on macOS:

```json
{
  "hooks": {
    "completed": [
      { "command": "/usr/bin/afplay", "args": ["/System/Library/Sounds/Glass.aiff"] }
    ]
  }
}
```

The `{payload}` value is `{ "event": "completed" }`. It contains no prompts, assistant
output, or result classification.

The hook waits for Pi's `agent_settled` event, after all automatic retries, compaction recovery,
and queued continuations have finished, then notifies once regardless of the result. The notice
means "this round of automatic execution has ended; you can return to inspect the result."
User-requested cancellation, such as pressing Esc, suppresses notification.

Configure this in `~/.dscode/hooks.json` or a trusted project's `.dscode/hooks.json`; global hooks
run first. Commands use the current sandbox/network access and the configured timeout, require
an external executable even in standalone builds, and run on the DSCode host. Failed notification
commands are reported as extension errors. Restart the session after changing the configuration.

### UI prompt hooks

Configure `hooks.uiPromptStart` to run a notification command when the session starts waiting
for a blocking UI prompt, and `hooks.uiPromptEnd` to clean up when it stops waiting.
For example, play a sound on macOS:

```json
{
  "hooks": {
    "uiPromptStart": [
      {
        "command": "/usr/bin/afplay",
        "args": ["/System/Library/Sounds/Glass.aiff"]
      }
    ]
  }
}
```

Use `~/.dscode/hooks.json` or a trusted project's `.dscode/hooks.json`. This works in the
standalone CLI without user extensions. Configuration loads at `session_start`; earlier
project-trust dialogs are not covered. Restart the session after changing the configuration.

`{payload}` contains `event: "uiPromptStart"` or `"uiPromptEnd"`, `promptId`, `kind` (`confirm`, `select`, `input`, `editor`,
or `custom`), `mode` (`tui`, `rpc`, `json`, or `print`), and an optional `title`. Custom dialogs
have no title metadata. Pi groups overlapping prompts into one waiting period. Commands
run on the agent host, including for RPC/HTTP clients, using current sandbox/network access;
they do not play sound on a remote client. A script can inspect `mode` to restrict notifications
to the terminal UI. Global hooks run before trusted-project hooks. Hook output does not answer
the dialog; failures are reported as extension errors and do not block or deny it. Subprocess
stdin waits and other waits outside Pi's UI prompt API do not trigger these hooks.

For persistent reminders, key each reminder by `promptId` from `{payload}`. DSCode generates a
UUID for each waiting period and includes the same ID in its start/end payloads. Different
sessions in the same workspace and later prompts with the same title receive different IDs.
All configured commands for that waiting period share the ID. Pi groups overlapping dialogs
within one session, so those dialogs share a single waiting period rather than separate IDs.
Unmatched or duplicate end events are ignored. Use `{cwd}` to display the project, not as the
reminder identity. For example, connect your own reminder script to both hooks:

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

End means the waiting period ended (answered, cancelled, timed out, or rejected), not that the
user approved the action. Start/end commands are serialized within each session, even if a hook
fails, so cleanup cannot overtake creation. They remain subject to hook timeouts but are not
cancelled with the agent turn, allowing cleanup after a cancelled prompt. They are not guaranteed
to finish if the process exits or crashes. Make reminder operations idempotent; this is a
notification lifecycle, not an approval-result API.

Graphical clients and IDE integrations can use the private workspace package `@aclisp/dsagent-core`
after completing the developer setup above. It exposes credential and settings APIs plus a typed RPC
client backed by the exact same Agent, tools, permissions, and local session format as the terminal client:

```ts
import { createDSCodeRpcClient } from "@aclisp/dsagent-core/rpc";

const client = createDSCodeRpcClient({ cwd: "/path/to/project" });
await client.start();
client.onEvent((event) => render(event));
await client.prompt("Review this repository");
```

The normal `@aclisp/dsagent` build embeds its matching Core build. npm publication is currently disabled;
developers should use the workspace setup above.

## Build from source

```bash
git clone https://github.com/aclisp/dsagent.git
cd dsagent
npm install --global pnpm@12
pnpm install
pnpm check
pnpm dev -C /path/to/project
```

The root package exposes a small set of primary commands:

- `pnpm build` builds the workspace packages and all production artifacts, including the CLI, web
  server, and vision CLI.
- `pnpm test` runs the full Vitest suite from the repository root, including tests under `packages/`.
- `pnpm typecheck` type-checks package, test, and root TypeScript. It may build workspace packages
  first because cross-package type entrypoints are generated under `dist/`.
- `pnpm check` is the CI/release gate: it builds production artifacts, checks test types, runs the
  full test suite, and performs package smoke checks.
- `pnpm dev` runs the CLI from source; `pnpm start` runs the bundled CLI at
  `dist/bundle/cli.js`, also used by the installed `dscode` command.

The original unbundled CLI is retained at `dist/cli.js`. Run it with
`pnpm start:unbundled` or `node dist/cli.js` for debugging or comparison.
Both variants use the same settings, credentials, sessions, and runtime behavior.
The CLI bundle includes pi's JavaScript dependencies for faster interactive startup;
native modules and assets remain installed dependencies. See [CLI bundling](CLI_BUNDLING.md).

Additional validation commands:

```bash
pnpm smoke:live        # real DeepSeek edit-and-test smoke flow
pnpm acceptance:live   # complete real-API feature acceptance
```

Daily development happens on `dev`. A versioned merge to `main` automatically creates the matching
GitHub Release and publishes the full and lean Docker Hub images after CI passes. See
[Releasing DSCode](RELEASING.md).

## Current boundaries

- DeepSeek Flash accepts image input; DeepSeek V4 Pro remains text-only.
- ChatGPT-plan access follows the models, limits, and workspace permissions available to the signed-in
  account; OpenAI API-key usage is billed separately by the API platform.
- The VS Code extension is a local integration and is not published to the Marketplace yet.
- Linux and Windows isolation depends on the Docker image you configure.
- DSCode is an early project. Claude Code and Codex currently have broader IDE, cloud, multimodal, and
  ecosystem support.

We do not claim that a feature checklist makes DSCode universally better. The project is designed to be
measured on real repository tasks by success rate, time, cost, safety, and human intervention.
