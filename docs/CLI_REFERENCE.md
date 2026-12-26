# CLI & Runtime Reference

[简体中文](CLI_REFERENCE.zh-CN.md)

## Login and startup

Install the [standalone executable](../README.md#standalone-executable-recommended) or
[build from source](../README.md#developers-build-from-source). Standalone does not require
Node.js, Bun, or pnpm. See its [runtime behavior](../standalone/README.md#runtime-behavior)
for differences from the Node.js build.

```bash
dscode -C ./my-project
```

From a source checkout, use `pnpm dev -C ./my-project` instead.

DSCode fills in missing model defaults in global `settings.json` without overwriting existing
values. The default provider is `deepseek`, and its default model is `deepseek-flash`.

In the terminal UI (TUI), run `/login` to choose a provider. When starting a new session without
an explicit model selection, Pi uses the saved default model if available, or chooses from the
available models. Use `/model` to change the current model, or override the startup choice with
`--provider <id> --model <id>`.

Use `dscode login [provider]` outside the TUI and `dscode auth status` to see which credential
sources are available without revealing secrets. For DeepSeek, `DEEPSEEK_API_KEY` can supply
the key without saving it. The endpoint is selected in this order: `--base-url`,
`DEEPSEEK_BASE_URL`, saved configuration, then `https://api.deepseek.com`.

WeChat server login is separate: run `dscode channels login wechat`, then restart the server.
See the [WeChat channel guide](../packages/wechat/README.md#登录与启用) for Docker and QR options.

## Sessions and everyday commands

| To… | Run |
| --- | --- |
| Continue the latest workspace session | `dscode -C ./my-project --continue` |
| Pick a saved session | `dscode -C ./my-project --resume` |
| Print a one-shot answer | `dscode -p "Explain the authentication flow"` |
| Stream events for automation | `dscode --mode json -p "Run the tests"` |
| Start a headless client session | `dscode --mode rpc` |
| Start a session without saving a transcript | `dscode --no-session` |

In the TUI, type `/` for the available commands and `/hotkeys` for shortcuts. Use
`dscode --help` for CLI flags and subcommands.

| TUI command | Purpose |
| --- | --- |
| `/new`, `/resume`, `/fork`, `/tree` | Start or navigate local sessions |
| `/status`, `/doctor`, `/jobs` | Inspect runtime status, health, and managed jobs |
| `/permissions`, `/effort`, `/settings` | Change session access, reasoning effort, or preferences |
| `/diff`, `/checkpoints [all]`, `/undo` | Review changes and restore a checkpoint |

In fullscreen mode, click a completed turn's `Worked for …` row to expand its work. `Alt+O`
toggles all work rows; `Ctrl+O` toggles tools in visible rows. To reopen a saved TUI session,
run the resume command printed on exit.

Paste an image into the TUI or pass it as `@screenshot.png` with a vision-capable model.
DeepSeek Flash accepts images; DeepSeek V4 Pro is text-only.

## Configuration and permissions

| Setting | Where to change it |
| --- | --- |
| DSCode home | `DSCODE_HOME` or `--agent-dir <dir>`, which overrides it for one run |
| TUI and model preferences | `/settings` or `$DSCODE_HOME/settings.json` |
| Credential storage and history policy | `$DSCODE_HOME/config.json` (or `DSCODE_CONFIG_PATH`) |
| Session storage directory | `DSCODE_SESSIONS_DIR` |

The home defaults to `~/.dscode`. Relative `--agent-dir` paths resolve from the launch
directory, not the workspace passed to `-C`. Set `"history": {"persistence": "none"}` to
avoid saving new transcripts by default.

`cli_auth_credentials_store` accepts `auto` (default), `file`, or `keyring`. Standalone uses
the file store. Keyring credentials are shared across homes; set `file` in each isolated
home **before** signing in if you want separate credentials.

`--effort` (also `--thinking`) overrides `DSCODE_EFFORT`, saved session effort, and settings,
in that order. Without a setting, DeepSeek defaults to `max` and other providers to `medium`.
Pi's `cacheWarming` defaults to `idle` and may incur charges between turns. Use `"streaming"`
to limit it to active runs or `"off"` to disable it in `settings.json`.

**Permissions control when DSCode asks; the sandbox controls what a command can access.**

| Permission | Behavior |
| --- | --- |
| `ask` | Approve commands, writes, and external MCP tool calls individually |
| `auto` (default) | Routine work runs automatically; sensitive operations still require approval |
| `full` | Skip approvals and allow host filesystem and network access |

In `auto` mode, destructive-command detection is a heuristic, not a security boundary.

The Node.js build defaults to `workspace-write` without command network access.
**Standalone defaults to `danger-full-access` with host and network access, but still uses
`auto` approvals by default.** Choose `--sandbox workspace-write` for isolation where a
backend is available. If the requested backend is unavailable, commands fail rather than
falling back to the host. See the [standalone runtime notes](../standalone/README.md#runtime-behavior)
and [Windows sandbox guide](WINDOWS_SANDBOX.md).

`--network` enables command network access for the run without selecting `full`. In the TUI,
you can also grant a command network or host access once or for the session. Use `-y` only in
a trusted workspace: it trusts project resources, skips approvals, and disables the sandbox.

The TUI restores the session’s permission mode, sandbox, and network settings on resume.

## Web handoff

Use `/web` to continue the selected saved conversation in a browser, `/web status` to check
its address and service status, and `/tui` to stop the service and take the conversation back.
Handoffs require an idle agent and no running `/jobs`. Keep the TUI process alive; the TUI and
Web do not synchronize live.

The service listens on `127.0.0.1:8899` by default. To connect from another device on the same
LAN, use your host's LAN address in the browser origin:

```text
/web --host 0.0.0.0 --url http://192.168.1.20:8899
```

Keep the generated URL private; it grants access. For remote access, use an HTTPS reverse
proxy and pass its origin with `--url`.

Browser requests can prompt for approval; IM and scheduled tasks cannot obtain new approvals.
See the [Web UI guide](../packages/web-ui/README.md#temporary-service-from-the-tui) and
[handoff networking notes](decisions/0007-tui-web-session-handoff.md#6-networking-and-persistent-preferences).

## Extensions and automation

- **MCP:** Use `/mcp` or `dscode mcp --help`. Global configuration is `$DSCODE_HOME/mcp.json`;
  trusted project configuration is `.pi/mcp.json`. Use `--no-mcp` to skip MCP, or `--no-tools`
  to disable all tools. In `auto` and `ask`, server-defined calls require approval; a server's
  read-only hint does not grant it. List grants with `/permissions` and revoke them with
  `/permissions revoke-mcp <tool-or-server-namespace|all>`.
- **Web tools:** When network access and DeepSeek credentials are available, discover `web_search`,
  `web_image_search`, and `web_fetch` with codemode's `searchTools()` or `describeTool()`.
  Image search returns links and source metadata without downloading images. Requests are billed by
  DeepSeek. `web_snapshots.retention_days` in `config.json` controls disk snapshot retention
  (default 30 days; `0` disables cleanup). See the [Core runtime guide](../packages/core/README.md).
- **Skills and hooks:** Project skills can live in `.agents/skills/`. For custom input,
  tool logging, and notifications, see the [Hooks guide](HOOKS.md).
- **IDE and other clients:** See the [Core SDK](../packages/core/README.md) and
  [VS Code extension](../editors/vscode/README.md).

### Background CLI children

Use the [delegation skill](../deploy/default-skills/dscode-delegate/SKILL.md) for one-shot tasks
and the [RPC guide](../deploy/default-skills/dscode-delegate/references/rpc.md) for follow-ups
or approvals. Docker includes the skill; for other installations, copy its directory into
`$DSCODE_HOME/skills/`.

A managed child uses its own model, permissions, sandbox, and network settings; it does not
inherit the parent's sandbox. The parent's command approval still applies to launch.
Children share the parent's workspace by default and cannot launch further managed children.
Use `/jobs` to inspect work in progress.
