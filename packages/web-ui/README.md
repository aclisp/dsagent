# @aclisp/dsagent-web-ui

The Web UI for the DSCode digital employee. It serves a friendly, mobile-first chat at `/chat`, a
raw diagnostic view at `/debug`, scheduled-task execution, and the optional Chat Provider binding.
The two browser clients in `static/app.js` and `static/chat.js` call the adapter's REST endpoints
with `fetch` and subscribe to its SSE event stream with `EventSource`. `static/` also holds the two
page implementations and the vendored `termino.js`.

## Run

```sh
pnpm install
pnpm --dir packages/web-ui build
node packages/web-ui/dist/server.js
```

Then open http://127.0.0.1:8899/chat/<workspaceId>.

## Temporary service from the TUI

Run `/web` in the DSCode TUI to continue its selected conversation in a browser and
start configured WeCom/WeChat channels. Enabled tasks in a trusted workspace run
automatically, even before `/web`. `/web status` shows Scheduler and IM state while
Web is running. The bundled `scheduled-tasks` skill is discovered through Pi: the initial prompt contains
its name, description and file path, and the Agent reads its instructions on demand.
This works in installed Node and standalone CLIs. Existing same-name skills take precedence.
`--no-skills` disables automatic discovery; explicit `--skill` paths retain Pi's behavior
and are carried into Web on handoff.

WeCom reads the TUI's inherited `IM_WECOM_*` variables. WeChat uses the binding saved
by `dscode channels login wechat` under the same `DSCODE_HOME`. Local initialization
failure rolls back the entire handoff; network authentication happens in the background.
Runtime channel faults are isolated and reported in the TUI.

Tasks are workspace-scoped. `session` tasks run in the active TUI or Web conversation;
`source` tasks run on the Web side and return to their originating IM conversation.
Missed occurrences are not replayed. Permissions come from the TUI. Browser requests use
browser approvals; IM and scheduled work reject new approvals and cancel other
interactive requests. Their results list unperformed operations, and Scheduler saves
these warnings in `lastRun.warnings`. The original TUI remains independently usable, with
the existing advisory reminder and possible history branching.

`/tui` resumes the Web branch, moves scheduled turns back to TUI, and stops HTTP
and IM. Takeback checks Agent and managed-job idleness; it may interrupt file delivery.
TUI exit stops the scheduler too.
New-version CLI and Server instances sharing the local coordination directory reject
conflicting workspace/account ownership. Crash-abandoned locks expire after 30 seconds;
separate hosts or isolated containers require separate deployment coordination.
See [ADR-0009](../../docs/decisions/0009-web-background-services.md) and
[ADR-0014](../../docs/decisions/0014-interactive-scheduler-handoff.md).

## Configuration (environment)

| Variable | Default | Meaning |
| --- | --- | --- |
| `WORKSPACES` | `dscode-workspace=<DSCODE_HOME>/workspace` on loopback hosts | Comma-separated `id=path` pairs; IDs must be 16-128 URL-safe characters (`A-Z`, `a-z`, `0-9`, `_`, `-`). Directories are created if missing. The implicit local default is predictable and is rejected when `HOST` is not a loopback address; use a random high-entropy ID for exposed deployments |
| `TZ` | `Asia/Shanghai` | Valid IANA timezone used by every recurring task; explicit blank or invalid values still fail startup |
| `RUNTIME_ARGS` | `--provider openrouter --model deepseek-v4.1-flash --permission auto --network --effort max` | Whitespace-split DSCode flags forwarded to every session. This default targets direct local startup; container deployments must override it with a sandbox backend such as `--sandbox danger-full-access`. Core supplies six default tools and Pi MCP discovery — see "Agent toolset". Add `--prompt-contract none` only for a deeply customized persona; the default remains `engineering`. |
| `DSCODE_VISION_MODEL` | — | OpenRouter model ID used by `dscode-vision`; the matching `models.json` entry must declare `input: ["text", "image"]` |
| `CHAT_AGENT_NAME` | `Steve Code` | Display name used throughout the friendly `/chat/:workspaceId` page; does not rename the raw debug UI |
| `HOST` / `PORT` | `127.0.0.1` / `8899` | Listen address |
| `MAX_UPLOAD_BYTES` | `104857600` (100 MiB) | Per-file upload size cap |
| `CORS_ORIGINS` | — | Comma-separated exact HTTP(S) origins allowed to call `/health` and `/v1/*`. Wildcards are rejected; `/share/*` remains unavailable to cross-origin JavaScript |
| `IM_WECOM_BOT_ID` | — | Optional WeCom smart-bot ID; together with `IM_WECOM_SECRET` and `IM_WECOM_BOT_NAME` enables the WeCom Chat Provider |
| `IM_WECOM_SECRET` | — | WeCom smart-bot secret; keep it in the deployment secret store and never in a prompt, task file, or log |
| `IM_WECOM_BOT_NAME` | — | Required when WeCom is enabled; exact display name used to find and strip `@BOT_NAME` from group text |
| `IM_WECOM_WS_URL` | `wss://openws.work.weixin.qq.com` | Optional custom WeCom WebSocket endpoint for a compatible/private deployment |
| `IM_WECHAT_ENABLED` | Auto-enable a saved binding | `false` disables WeChat; `true` requires a binding created with `dscode channels login wechat`. Restart after login. |

## Headless Chat Provider composition

`createWebUiServer` accepts `chatProviders` for in-process multi-Provider integration. Each Provider
publishes normalized conversation messages through `subscribe`, implements conversation-aware `reply`
and `send`, and has its own lifecycle. The Server binds every Provider to the first configured workspace
through one shared alias registry and `SessionPort`; all inbound messages therefore use the same Session
and global busy boundary while each reply remains tied to its original conversation and Provider.

The production entry point creates the first real Provider, `WeComChatProvider` from the dedicated
`@aclisp/dsagent-wecom` package, when `IM_WECOM_BOT_ID`, `IM_WECOM_SECRET`, and `IM_WECOM_BOT_NAME` are
configured. It uses the official
[`@wecom/aibot-node-sdk`](https://github.com/WecomTeam/aibot-node-sdk) WebSocket long connection;
the SDK owns authentication, heartbeat, reconnect, frame acknowledgements, media decryption, and
media upload. The Provider accepts text and supported `mixed` messages from any group that contain the exact
`@BOT_NAME` mention, plus direct text, `mixed`, image, file, and voice messages without a mention. A mention
inside quoted content never triggers a group request, while an outer message containing only the real mention
can trigger when it carries usable quoted content. Supported text, `mixed`, and voice quotes are represented as
Markdown quote blocks; quoted image/file media follows the same attachment path. Standalone group voice,
video, card, other-bot, and unsupported messages are ignored. The Provider strips the exact group mention
before handing the message to the provider-neutral Chat Client. Incoming mixed/standalone images and supported
quoted images/files are downloaded immediately into the workspace's `uploads/` directory and represented with
the same `[Uploaded files: ...]` prompt marker used by the Chat UI. Replies use the original callback frame as a
one-shot Markdown response; source scheduled output is sent as a new Markdown message to the conversation that
created the task. WeCom text delivery is capped
at 20,480 UTF-8 bytes; an oversized output is treated as a permanent delivery failure and remains visible
in the Web UI Session. Before either text delivery path, DSCode bearer URLs (`/chat/<workspaceId>`,
`/debug/<workspaceId>`, `/share/<workspaceId>/...`, and workspace-scoped query URLs) are replaced with
`[私密链接已隐藏]`; ordinary external URLs remain unchanged.

WeCom's protocol delivers standalone image/file/voice callbacks for single chats; the Provider uses the voice
transcript supplied by WeCom and does not download audio. Group images continue to use `mixed` messages and
group attachments use supported quoted media. Incoming media is capped by
`MAX_UPLOAD_BYTES` (100 MiB by default), and files remain in `uploads/` with the same persistence semantics
as browser uploads.

When an assistant explicitly cites a workspace-relative file in backticks (for example
`` `reports/result.pdf` ``), the WeCom Provider uploads and sends that file after the text response.
Only explicitly cited files inside the current workspace are eligible; it never scans the workspace.
Outbound media is best-effort, limited to five files per response, and bounded by the WeCom SDK's roughly
50 MiB upload limit. Text delivery remains authoritative, so a failed attachment does not cause the text
response to be retried or add a failure notice to the conversation.

For groups, the mention must be inserted with WeCom's mention picker. Pasting ordinary text that visibly
contains `@BOT_NAME` does not create a platform mention, so WeCom does not send a WebSocket callback and the
Provider cannot process it. Matching `@BOT_NAME` anywhere in `text.content` applies only after such a callback
exists; direct messages do not require a mention.

The implementation lives in `packages/wecom`; the Web UI keeps the SDK as a runtime dependency because the
server bundle intentionally leaves third-party imports external.

The binding adds no HTTP routes and is removed when the Server closes. If none of the required
WeCom variables are set, the Provider remains disabled. Partial configuration fails Server startup
instead of silently starting an unusable connection.

## Scheduled tasks

The Server watches the first workspace's `.dscode/schedules.yaml` and writes scheduler-owned
runtime state to `.dscode/schedules.status.json`. Both one-time and Croner-native recurring tasks
run through the same shared Session as browser and Provider requests. `delivery: session` keeps the
result in Web UI; `delivery: source` sends completed output to the originating IM conversation recorded
by the Scheduler. The source file has this shape:

```yaml
version: 1
tasks:
  - id: contract-reminder
    enabled: true
    type: once
    at: "2026-08-26T09:00:00+08:00"
    delivery: session
    prompt: |
      提醒我跟进合同签署。

  - id: weekday-report
    enabled: true
    type: cron
    cron: "0 18 * * 1-5"
    delivery: source
    prompt: |
      检查今天的工作情况并给出总结。
```

The built-in `scheduled-tasks` skill edits this file when a user asks the Agent to manage a task. Web UI
requests use `session`; IM requests use `source`, which is bound automatically to the current group or
direct conversation. The skill never writes or exposes the internal source alias, reads the status file
before confirming a change, and does not expose internal IDs or Cron expressions in ordinary confirmations.

Use `type: once` with an RFC 3339 timestamp containing `Z` or an explicit offset, or `type: cron` with
Croner's native syntax. Recurring tasks inherit the configured `TZ`; occurrences must be at least five
minutes apart. The file accepts at most 100 tasks, prompts are limited to 32 KiB, and IDs use lowercase
letters, digits, and hyphens with a 64-character limit. Invalid files are rejected as a whole, while
the previous valid configuration keeps running. A finite recurring schedule becomes disabled when it
has no future occurrence; an expired one-time task remains in the file after it is consumed.

There is no task CRUD route, central queue, or persistent delivery outbox. Missed occurrences are not
replayed after restart, downtime, or a late callback; an overlapping recurring occurrence is skipped.
Submission retries are bounded, accepted Turns are not rerun, and failures do not produce periodic
notifications. A `source` task still executes when its Provider or alias is unavailable, with its result
remaining in the Web UI and no fallback or queued delivery. The full product rules are in [docs/AI_WORKER.md](../../docs/AI_WORKER.md).

## Workspaces as a secret

When `WORKSPACES` is omitted on a loopback host, the server creates one local workspace at
`<DSCODE_HOME>/workspace` with the ID `dscode-workspace`; its chat page is
`/chat/dscode-workspace`. Otherwise, the chat page is served only at `/chat/:workspaceId`;
`/` and unknown ids return 404. The id is the bearer credential for
the whole deployment — whoever holds the URL can open the page and, because the same id
gates the API (`GET /v1/sessions` requires `?workspaceId=`), reach the full-access agent.
Share exposed URLs out-of-band (e.g. `https://host/chat/<workspace-id>`). The explicit ID should
be high-entropy so it can't be guessed; exposed deployments must set `WORKSPACES` explicitly.

## Docker

The default public Docker Hub product image is
`docker.io/aclisp/dsagent:latest`; pin a version tag or digest for production.
The commands below are for maintainers who need local lean/full image builds.

The image stays lean (Node + app). Office/PDF tools for the agent (LibreOffice, poppler,
ghostscript, qpdf, pandoc) are added by a derived image built once on the live env server.

```sh
# On the dev machine — build the lean image (amd64, so it deploys to AMD64 hosts like
# EC2/ECS; on Apple Silicon this runs under emulation and is slower on the first build).
DOCKER_DEFAULT_PLATFORM=linux/amd64 docker build -t dscode-server:lean .

# On the live env server — build the derived image once (adds the tool layer, cached locally).
docker build -f deploy/tools.Dockerfile --build-arg LEAN_IMAGE=dscode-server:lean -t dscode-server .

# Run (yolo + volumes + security).
# To enable the WeCom adapter, add these three required options below. Inbound messages from every group
# are accepted when they contain a real mention; direct messages do not require a mention:
#   -e IM_WECOM_BOT_ID='<wecom bot id>'
#   -e IM_WECOM_SECRET='<wecom bot secret>'
#   -e IM_WECOM_BOT_NAME='<wecom bot display name>'
DSCODE_PROMPT_PROFILE=steve
docker run -d --name dscode \
  -p 8899:8899 \
  -v dscode-home:/root/.dscode \
  -v dscode-workspace:/workspace \
  -v "$HOME/.dscode/models.json":/root/.dscode/models.json:ro \
  -v "$PWD/deploy/prompt-profiles/$DSCODE_PROMPT_PROFILE/SYSTEM.md":/root/.dscode/SYSTEM.md:ro \
  -v "$PWD/deploy/prompt-profiles/$DSCODE_PROMPT_PROFILE/favicon.png":/app/packages/web-ui/static/favicon.png:ro \
  -v "$PWD/deploy/default-files/APPEND_SYSTEM.md":/root/.dscode/APPEND_SYSTEM.md:ro \
  -v "$PWD/deploy/default-files/AGENTS.md":/root/.dscode/AGENTS.md:ro \
  -v "$PWD/deploy/locked-workspace-pi":/workspace/.pi:ro \
  -e "WORKSPACES='<workspace-id>=/workspace'" \
  -e TZ='Asia/Shanghai' \
  -e 'RUNTIME_ARGS=--permission full --network --sandbox danger-full-access --provider openrouter --model <model> --effort max' \
  -e DSCODE_VISION_MODEL='<vision model>' \
  -e CHAT_AGENT_NAME='Steve Code' \
  -e OPENROUTER_API_KEY='<your key>' \
  --init \
  --cap-drop ALL --security-opt no-new-privileges \
  dscode-server
```

The same deployment is available as the generic `docker-compose.example.yml` at the repo root.
Copy it and `.env.example` into `.local/<instance>/`, then configure that instance's `.env`:
`DSCODE_INSTANCE_NAME`, `DSCODE_HOST_PORT`, `WORKSPACE_ID`, `TZ`, `OPENROUTER_API_KEY`, `MODEL`,
`VISION_MODEL`, and `DSCODE_PROMPT_PROFILE`. Run `docker compose up -d` from the instance directory
to create or update it;
`docker compose down` stops it without touching its project-scoped named volumes. Creating another
instance only requires another local directory and different `.env` values. The template contains
no machine-specific paths; its prompt mounts resolve through the repository-relative `../../deploy`.

- **Volumes.** The `docker run` example uses `dscode-home` and `dscode-workspace`; Compose creates
  `<instance>_home` and `<instance>_workspace`. They hold the adapter's config, persisted sessions,
  and working directory. `models.json` is mounted `:ro` so the container can't rewrite it.
- **`RUNTIME_ARGS` is required in a container** — when unset, the Web UI uses its local-development
  default, whose `workspace-write` sandbox has no backend inside a Linux container. Pass the explicit
  container value shown in the `docker run`/Compose examples, including `--sandbox danger-full-access`
  (which also skips mid-chat approval dialogs).
- **`HOST=0.0.0.0`** is set in the image; the app default (`127.0.0.1`) is unreachable from outside
  a container.
- **Process reaping.** `--init` starts Docker's minimal init process as PID 1 so orphaned
  subprocesses are reaped and termination signals are forwarded. The Compose deployment uses
  `init: true`; recreate an existing container after enabling it.
- **Security.** `--cap-drop ALL --security-opt no-new-privileges` contains the full-access agent.
  No `--cap-add`: the image pins apt's sandbox to root and ships `git` + `ca-certificates` +
  `ripgrep` + `procps`, so apt, HTTPS git/curl, `rg` search, and process tools (`ps`/`pgrep`/`free`)
  work under the full cap-drop.
- **Provider keys and models.** Keys referenced in `models.json` as `$ENV` must be passed with
  `-e`. An example lives at `deploy/models.json.example` — copy it to
  `~/.dscode/models.json`, replace the `baseUrl` placeholder, and declare both the main model
  and the `DSCODE_VISION_MODEL`. The vision entry must include `"image"` in its `input` array.
- **LibreOffice.** In a container, conversion can hang on the user profile lock — add
  `--env:UserInstallation=file:///tmp/lo_profile` to `libreoffice --convert-to`.

## Agent toolset

CLI and Web/HTTP hosts support `ask`, `auto`, and `full` permissions.
`--sandbox read-only` remains available as a command sandbox boundary.
HTTP rejects `/base-url` and session-navigation commands without invoking the model.
`--no-tools` takes precedence over tool selection.

The default tools are `read,exec_command,write_stdin,apply_patch,codemode`.
Pi owns MCP discovery, schema, OAuth, and `/mcp`. Global config is `DSCODE_HOME/mcp.json`;
trusted projects use `.pi/mcp.json`. Default MCP exposure is `codemode`, so tools are
callable from scripts without advertising every schema. Codemode's `searchTools()` and
`describeTool()` discover tools without changing the model's active tool declarations.
`tool_search` is opt-in through `--tools` or server `exposure: "deferred"`, which
activates it automatically; `exposure: "direct"` advertises tools immediately.
`--tools` chooses the initial active set; `--no-mcp` skips MCP and `--no-tools` disables all tools.
Nested codemode calls keep DSCode's permissions and checkpoints. Server-defined MCP
tools require per-call approval in `ask`/`auto`; the three standard resource helpers
list and read context without approval in every mode. SSE events retain `parentToolCallId`, and
history includes the parent's `nestedCalls` records. Pi's script store is persisted in the
session history.
The server does not automatically prune session files; compaction retains the full persisted
history. Users manage disk usage through explicit cleanup.

`read` is pi's built-in file reader — it's included because pi
only advertises skills to the model when the `read` tool is active: `~/.dscode/skills` is
auto-discovered and listed in the system prompt, and the model loads a skill's `SKILL.md` via
`read`.

The Web UI keeps the CLI checkpoint commands available. `/checkpoints` lists the last settled turn's
`apply_patch` checkpoints, earliest first; `/checkpoints all` lists the current branch's full history.
A turn spans the first `agent_start` through `agent_settled`, including retries and queued
continuations. Empty turns are recorded, so a turn without patches does not display older checkpoints
after a refresh or resume. Sessions recorded before turn tracking remain available through
`/checkpoints all`. `/diff` displays the latest active patch, and
`/diff <checkpoint-id>` displays an earlier patch (including an undone patch).
`/diff history` opens a checkpoint picker, newest first, with 10 checkpoints per page
and Older/Newer options. Diffs appear in a complete,
scrollable monospace block, and `/undo` restores the latest active checkpoint after browser
confirmation. Cancelled, successful, and rejected restores are shown immediately. `--force`
confirms that later edits will be overwritten; it does not bypass workspace path protection.
The command output is not replayed automatically after a refresh, so run the command again to
query the persisted checkpoint state. Edits made through `exec_command` or other tools do not
create checkpoints.

### CLI child processes

Web agents can start ordinary DSCode CLI children using the existing `exec_command`
and `write_stdin` tools. The image includes `/usr/local/bin/dscode`; trusted direct calls
resolve the fixed installation entrypoint, preserve model credentials, and use the
child's own CLI permissions. Children share the parent's working directory by default.
Managed child depth is limited to one level: parents can launch multiple children,
but children cannot launch another DSCode child through `exec_command`.

Launch with `yield_time_ms: 0` and `timeout_ms: 0`, then immediately send EOF through
`write_stdin` to start a print-mode task. Collect results before the parent concludes.
For approvals and follow-up interaction, use RPC mode and keep stdin open. The parent
handles JSONL requests and responses; child dialogs are not automatically forwarded to
the Web UI. See [the CLI reference](../../docs/CLI_REFERENCE.md#background-cli-children).

### Vision analysis CLI

The lean image installs `/usr/local/bin/dscode-vision`, backed by the minified standalone
bundle at `/app/dist/vision-cli.js`. It analyzes one PNG, JPEG, GIF, or WebP image through the
OpenRouter model selected by `DSCODE_VISION_MODEL`:

```sh
dscode-vision --image "uploads/screenshot.png" --prompt "Explain this error"
```

When the command is issued through `exec_command`, Core recognizes only this exact, narrow
syntax and starts the fixed bundle without a shell. The child receives `OPENROUTER_API_KEY`,
the vision model setting, and the current main-agent thinking level through an environment
allowlist. Ordinary commands still have all model credentials stripped; wrappers, pipes,
redirections, command substitution, and command chaining do not enter the trusted path.

The vision process reads the mounted `models.json` but does not read the shared `auth.json`,
load skills or context files, create a session, or expose tools to the vision model. Its text
result returns to the main agent as ordinary `exec_command` output. The bundled `dscode-vision`
skill tells the main agent when to call the CLI and to turn its observations into a natural answer
rather than forwarding raw output.

Common failures are a missing `DSCODE_VISION_MODEL`, no matching `models.json` entry, a model that
does not declare image input, a missing OpenRouter key, and an invalid, unsupported, or oversized
image. Ordinary commands seeing an empty `OPENROUTER_API_KEY` is expected: only the strictly parsed
vision command receives it. This protects against accidental disclosure, not an actively hostile
root process inside the same container.

### Default skills

The image ships six skills — `dscode-vision`, `dscode-delegate`, `grill-me`,
`publish-artifact`, `scheduled-tasks`, and `skill-creator` —
bundled in `deploy/default-skills/`. Because `/root/.dscode` is a named volume, the entrypoint
(`deploy/docker-entrypoint.sh`) copies them into `~/.dscode/skills` on every container start,
only when missing, so existing deployments pick them up without user skills being overwritten.
They're auto-discovered by pi (the user skills dir is not trust-gated) and listed in the system
prompt now that the `read` tool is active. Add user skills by dropping directories into the
volume's `/root/.dscode/skills/`.

`dscode-delegate` loads child-launch guidance on demand. It uses the same discovery and
seeding mechanism as `dscode-vision`; ordinary CLI and standalone users install its
directory manually into their skills directory.

`scheduled-tasks` is also a built-in fallback for Web runtimes with a Scheduler,
including `/web` in Node and standalone CLIs. Existing seeded or user-installed
copies win; the fallback uses the same canonical Markdown source.

`publish-artifact` is available in private chat on both the independent Web
server and TUI `/web`. Ask the agent to publish a static directory such as
`dist/` with entry `index.html`. Review the file list and reply with your
confirmation to get a share link. IM and scheduled tasks can also publish a
draft in their session. Ask the agent to list or revoke links for the current
workspace. Published snapshots and revocations are stored in `DSCODE_HOME`
and survive Web restarts.

### Prompt profiles and protected prompt files

Compose selects the product identity with `DSCODE_PROMPT_PROFILE` and directly mounts the matching
`deploy/prompt-profiles/<name>/SYSTEM.md` over `/root/.dscode/SYSTEM.md`, and mounts the profile's
`favicon.png` over the Web UI static asset. The default is `steve`; `assistant` is also bundled.
Both replace Pi's built-in base prompt. The favicon is also used as the friendly chat header and
assistant-message avatar. Adding another product profile requires a directory containing both
files and that name in the instance's `.env`:

```text
deploy/prompt-profiles/<name>/
├── SYSTEM.md
└── favicon.png
```

All product profiles share `deploy/default-files/APPEND_SYSTEM.md`, which contains the
implementation-confidentiality boundary. `AGENTS.md` remains the shared Web UI output and
file-citation guidance. Compose mounts all three effective global files read-only, so the agent
cannot edit, replace, or delete them. `CHAT_AGENT_NAME` is independent of the prompt profile; set it
in `.env` when a profile should use a different name in the friendly chat UI.

Pi gives prompt files in a trusted workspace's `.pi` directory precedence over global prompt
files. The normal Compose template therefore mounts `deploy/locked-workspace-pi` read-only at
`/workspace/.pi`, preventing a full-access agent from creating a workspace `SYSTEM.md` or
`APPEND_SYSTEM.md` to bypass the protected global files.

For developer Debug mode, copy `docker-compose.debug.example.yml` next to the instance Compose file
and recreate with both files:

```sh
cp ../../docker-compose.debug.example.yml docker-compose.debug.yml
docker compose -f docker-compose.yml -f docker-compose.debug.yml up -d
```

The override mounts `deploy/debug-workspace-pi` instead. Its zero-byte `SYSTEM.md` shadows the
product identity and restores Pi's built-in base; its zero-byte `APPEND_SYSTEM.md` shadows and
removes the confidentiality boundary. `AGENTS.md`, skills, and DSCode's engineering contract remain
available. The workspace must be trusted for Pi to load these workspace-level overrides; direct
HTTP sessions use a trusted workspace by default. Debug mode retains the selected product profile's
favicon unless its Compose override explicitly mounts a different image.

The image entrypoint still seeds missing `APPEND_SYSTEM.md` and `AGENTS.md` into `DSCODE_HOME` for
deployments that do not use these Compose mounts. Existing named-volume files are preserved, while
the direct read-only mounts above take precedence in the normal deployment.

## File upload / download

These endpoints are web-ui layer (not part of the http-adapter API). Files live in the
workspace's `uploads/` subdirectory, so the agent reads and writes them by workspace-relative
paths from its working directory.

- `POST /v1/workspaces/:workspaceId/files` — multipart upload (field `files`, one part per file).
  Writes each file to `<workspace>/uploads/<name>` (overwrites an existing file of the same name)
  and returns `{ files: [{ name, path, size }] }`. Filenames are sanitized to a bare basename;
  oversized files are rejected with 413 (`MAX_UPLOAD_BYTES`).
- `GET /share/:workspaceId/<relative-path>` — share/view a workspace file. Resolves within the
  workspace (rejects `..` escapes and symlinks pointing outside), serves browser-consumable
  files inline and everything else as an attachment, always with `X-Content-Type-Options: nosniff`.

The page's Upload button posts to the upload endpoint and prints a confirmation line with a
share link; the agent references them from the workspace. Upload and Stop share one header
slot — Upload shows while idle, Stop replaces it while a turn runs (uploading mid-turn would be
useless: the agent reads files only at the next prompt). The uploaded paths are injected into the
next message the page submits, so the agent learns about them in context; the hint is sent once
and cleared. Share links are rendered client-side: a backticked span
counts as a file only when it looks like a path (no whitespace or shell/URL metacharacters, and
either a directory separator or a dotted name like `report.pdf` — a bare `.md` stays plain), and
`/workspace/…` paths always link. Anything else — `exec_command`,
`npm install`, `v1.2` — stays plain text. The bundled `AGENTS.md` already asks the agent to
cite user-visible files by path; edit `~/.dscode/AGENTS.md` to customize that behavior:

```md
When you create a file the user should see, save it in the workspace and cite it as a
backticked workspace-relative path (e.g. `uploads/report.pdf`).
```

## What the page does

Boots from the `workspaceId` in the URL, attaches to an active
session or creates/resumes one, renders history from `GET /v1/sessions/:id/messages`, then
chats over `POST /turns` while watching the SSE stream — assistant text streams live,
tools print one line per phase, and
`confirm`/`select`/`input`/`editor` requests are answered inline. Multiple open clients
see each other's input: the `running` turn event carries the submitted message, and a
page skips only its own (matched by `clientId`). Thinking and compaction show as transient indicators, and the agent's
live working status counts up in the disabled input line (the TUI's
"esc to interrupt" suffix becomes " · Stop to interrupt"). The Stop button aborts
the running turn. Refreshing the page reattaches and re-renders.

Chat loads up to 10 recent turns at a time (256 KiB soft target, never splitting a turn).
Scroll toward the top or select “加载更早的消息” to load earlier turns without losing your
reading position. Reconnecting syncs changes after the last confirmed turn, replacing
any unfinished tail. Reloading or compacting the session can invalidate the cursor; in
that case Chat starts from the newest page again. The debug view still uses full history.

The friendly `/chat/<workspaceId>` view hides internal protocol markers: IM-originated user messages
show only a “群聊” or “单聊” source badge, while scheduled-task messages
appear as centered event cards without task IDs, Cron expressions, or run metadata. While waiting,
the collapsed work card shows the current activity. Opening it lists tool calls in order; each
call can be opened to inspect the available parameters, progress, and result. After a refresh, the
card reflects session history, which does not retain live progress or full nested tool results. The diagnostic
`/debug/<workspaceId>` view keeps the raw events and technical details. Both views attach to the same
workspace Session, so a task or group message is visible in the shared conversation.

## Input behavior

The chat input starts at one row, expands for wrapped or pasted multiline content up to three rows,
and shows a vertical scrollbar beyond that limit. Enter submits the current input; Shift+Enter
inserts a newline.

## v1 limitations

- Input is disabled while a turn runs; dialogs and the Stop button are the only
  interactions mid-turn.
- One attached session at a time (matches the adapter's one-session-per-workspace rule).

## Vendored dependency

`static/termino.js` is the upstream source of
[Termino.js](https://github.com/MarketingPipeline/Termino.js) (MIT, v2.0.0) — it is not
published on npm. Planned phase-2 improvements (multi-line input, richer rendering,
mid-turn input) will be made directly on the vendored copy.

Local modifications so far:

- `termInput` folds the answer into the question line on Enter instead of re-echoing it
  with a `> ` caret (keeps the transcript one line per exchange, matching the history
  rendering); empty answers no longer emit a blank prompt line. The answer is appended
  as a text node, not parsed as HTML.
- `cancel_input()` settles a pending `input()` question without keypress input — it
  resolves `undefined` (like an empty answer) and detaches the question's keypress
  listener. The page uses it to drop a dialog prompt when its turn ends.
- `input(question, { autoScroll: false })` lets the debug page manage scrolling.
  Output follows the bottom until the reader scrolls up, pauses during touch
  dragging, and resumes when the reader returns to the bottom or submits input.
