# DSCode compared with Claude Code and Codex

[中文](COMPARISON.md)

## Positioning

DSCode is an open-source agent runtime built on Pi. It defaults to DeepSeek Flash (`deepseek-flash`)
and supports other model providers. It is designed for local repositories and self-hosted deployments,
where you can inspect and change the tools, permissions, and runtime behavior.

Claude Code and Codex also support parallel agents, worktrees, sandboxing, and extensions. The
differences are in model defaults, how you interact with each product, and how you can deploy it.

## Current comparison

| Dimension | DSCode | Claude Code | Codex |
| --- | --- | --- | --- |
| Design focus | Local repositories and self-hosting; DeepSeek by default, with provider choice | General-purpose Claude coding workflows | General-purpose OpenAI coding workflows |
| DeepSeek integration | Responses by default, with request and effort adaptation and local session replay | DeepSeek documents an [Anthropic-compatible integration](https://api-docs.deepseek.com/guides/anthropic_api) | DeepSeek documents a [Responses-compatible integration](https://api-docs.deepseek.com/quick_start/agent_integrations/codex/) |
| Model access and images | Multiple providers; `openai` accepts a ChatGPT account or API key. DeepSeek Flash accepts images; V4 Pro is text-only | Claude account or API; image support depends on the model | ChatGPT plan or API key; image support depends on the model and client |
| Context and cost | 1M context for the built-in DeepSeek models; `/status` shows context, cache hits, tokens, effort, and estimated cost | Context and usage depend on the model and client | Context and usage depend on the model and client |
| Parallel work | Background CLI children; explicit worktree coordination | Subagents, background sessions, agent teams, and worktrees, among other options | Subagents and worktrees in supported clients |
| Safety | `auto` approvals by default; the Node.js CLI defaults to `workspace-write` without command network access, standalone to `danger-full-access` with host and network access | Configurable approvals, filesystem sandbox, and network rules | Local CLI/IDE default to workspace sandboxing without command network access; cloud settings are separate |
| Runtime ownership | MIT-licensed runtime with a modifiable DeepSeek adapter | Proprietary product runtime; Anthropic publishes its sandbox runtime separately | Open-source CLI alongside other OpenAI product surfaces |
| Extensibility | `AGENTS.md`, `CLAUDE.md`, Skills, hooks, MCP, JSONL, RPC | Project instructions, skills, hooks, MCP, plugins | `AGENTS.md`, skills, hooks, MCP, plugins, SDK, app server |
| Use and deployment | CLI, local VS Code integration, self-hosted Web and REST/SSE, WeCom/WeChat, and scheduled tasks | CLI, IDE, desktop, and browser | CLI, IDE, desktop, Web, and managed cloud |

Provider compatibility does not imply feature parity across clients or models.

## Where DSCode is differentiated

### 1. DeepSeek Responses adaptation

DSCode adapts DeepSeek requests on top of Pi's Responses implementation and replays the context the
model needs from local JSONL sessions. Official DeepSeek Flash Responses requests can reuse image
`file_id` references through the Files API instead of resending the bytes each time. This describes
DSCode's integration, not an exclusive ability to use DeepSeek.

### 2. Cache and cost visibility

`/status` separates cache hits from uncached input. Its cost estimate uses fixed rates from model
metadata, not live or time-of-day pricing. For actual rates, see the
[DeepSeek pricing page](https://api-docs.deepseek.com/quick_start/pricing/).

### 3. Background CLI children

The parent launches DSCode children through `exec_command` and collects results with `write_stdin`.
Children can edit and test using their own model, effort, and permissions; the parent's approval
rules still apply to launch. Managed children are limited to one level and share the workspace by
default. Choose a worktree explicitly for isolation, or use RPC for follow-ups and approvals.
See the [CLI reference](CLI_REFERENCE.md#background-cli-children).

### 4. Local, inspectable control

DSCode saves sessions locally by default and strips model-provider API keys from ordinary command
environments. `apply_patch` creates durable checkpoints for successful patches, and `/undo` refuses
to overwrite later changes by default. Approvals and sandboxing are separate; see the
[CLI reference](CLI_REFERENCE.md#configuration-and-permissions) for distribution defaults and overrides.

### 5. A shared, self-hostable runtime

The CLI, Web UI, and [REST/SSE interface](../packages/http-adapter/README.md) share the same Core
runtime. You can hand off a TUI conversation to a browser or [self-host the Web server](../packages/web-ui/README.md)
with WeCom, WeChat, and scheduled tasks. These features do not require a DSCode-hosted control plane,
but inference requests still go to the configured provider.

## What we do not claim

- DSCode is not universally better than Claude Code or Codex.
- Parallel agents, worktrees, sandboxing, skills, hooks, and MCP are not unique to DSCode.
- Low API prices do not make parallel execution free.
- A 1M context window does not remove the need for search, focused reads, and compaction.
- DSCode supports image input on compatible models, but does not match competitor cloud, IDE,
  multimodal-workflow, or ecosystem maturity.

The right comparison is a shadow evaluation on the same repository tasks, measuring success rate, wall
time, cost, safety, unrelated diffs, and human intervention—not a feature checklist.

## Official references

- [DeepSeek image inputs](https://api-docs.deepseek.com/guides/vision)
- [Claude Code parallel agents](https://code.claude.com/docs/en/agents)
- [Claude Code subagents and worktrees](https://code.claude.com/docs/en/sub-agents)
- [Claude Code sandboxing](https://code.claude.com/docs/en/sandboxing)
- [Codex subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)
- [Codex worktrees](https://learn.chatgpt.com/docs/environments/git-worktrees)
- [Codex sandboxing](https://learn.chatgpt.com/docs/sandboxing)
- [Codex authentication](https://learn.chatgpt.com/docs/auth)
- [Codex image inputs](https://learn.chatgpt.com/docs/image-inputs)
