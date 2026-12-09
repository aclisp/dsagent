# DSCode 与 Claude Code、Codex 的对比

[English](COMPARISON.en.md)

## 产品定位

DSCode 是基于 Pi 的开源 Agent 运行时，默认使用 DeepSeek Flash（`deepseek-flash`），也可切换到其他供应商。
它面向本地仓库和自托管部署，用户可自行检查和修改工具、权限及运行逻辑。

Claude Code 和 Codex 也支持并行 Agent、worktree、沙箱和扩展。区别在于各自的默认模型、运行入口和部署方式，
而不是这些功能是否存在。

## 当前对比

| 维度 | DSCode | Claude Code | Codex |
| --- | --- | --- | --- |
| 设计重点 | 本地仓库、自托管、默认 DeepSeek，可切换供应商 | 面向 Claude 的通用编程工作流 | 面向 OpenAI 模型的通用编程工作流 |
| DeepSeek 接入 | 默认走 Responses；适配请求和思考力度，由本地会话回放上下文 | DeepSeek 提供 [Anthropic 兼容接口和接入指南](https://api-docs.deepseek.com/guides/anthropic_api) | DeepSeek 提供 [Responses 兼容接口和接入指南](https://api-docs.deepseek.com/quick_start/agent_integrations/codex/) |
| 模型接入与图片 | 支持多个供应商；`openai` 支持 ChatGPT 账号或 API key；DeepSeek Flash 支持图片，V4 Pro 仅支持文本 | Claude 账号或 API，图片支持取决于模型 | ChatGPT 套餐或 API key，图片支持取决于模型和使用入口 |
| 上下文与成本 | 当前内置的 DeepSeek 模型为 1M 上下文；`/status` 显示上下文、缓存命中、token、思考力度和估算费用 | 上下文和用量由所选模型及产品入口决定 | 上下文和用量由所选模型及产品入口决定 |
| 并行工作 | 后台 CLI 子进程；需要隔离时显式安排 worktree | 子 Agent、后台会话、Agent Teams 和 worktree 等 | 子 Agent，以及支持该功能的入口中的 worktree |
| 安全 | 默认 `auto` 审批；Node.js CLI 默认 `workspace-write`、命令禁网；独立版默认 `danger-full-access`，可访问宿主机和网络 | 可配置审批、文件系统沙箱和网络规则 | 本地 CLI/IDE 默认工作区沙箱、命令禁网；云端使用独立配置 |
| 运行时可修改性 | MIT 开源运行时，可修改 DeepSeek adapter | Claude Code 产品运行时不开源；沙箱运行时单独开源 | 开源 CLI，以及其他 OpenAI 产品入口 |
| 扩展 | `AGENTS.md`、`CLAUDE.md`、Skills、hooks、MCP、JSONL、RPC | 项目指令、skills、hooks、MCP、plugins | `AGENTS.md`、skills、hooks、MCP、plugins、SDK、app server |
| 运行与部署入口 | CLI、本地 VS Code 集成、自托管 Web/REST + SSE、企业微信/微信和定时任务 | CLI、IDE、桌面和浏览器 | CLI、IDE、桌面、Web 和托管云 |

能接入某个供应商，不代表不同客户端或模型组合的功能完全一致。

## DSCode 的差异化

### 1. 针对 DeepSeek 的 Responses 适配

DSCode 在 Pi 的 Responses 实现上调整 DeepSeek 请求，并从本地 JSONL 会话回放模型所需的上下文。
调用官方 DeepSeek Flash 的 Responses 接口时，可以通过 Files API 复用图片的 `file_id`，避免每次重传图片。
这些是 DSCode 的适配方式，并不意味着只有 DSCode 能接入 DeepSeek。

### 2. 缓存与成本透明

`/status` 区分缓存命中和未缓存的输入。费用基于模型元数据中的固定费率估算，不反映实时价格或分时计费；
实际费率以 [DeepSeek 官方价格页](https://api-docs.deepseek.com/quick_start/pricing/)为准。

### 3. 后台 CLI 子进程

父 agent 通过 `exec_command` 启动普通 DSCode 子进程，通过 `write_stdin` 获取结果。
子进程可以编辑和测试，使用自己的模型、思考力度及权限；启动仍走父会话的审批流程。
托管子进程只支持一层，默认共用工作区。需要隔离时显式选择 worktree；需要后续交互或审批时使用 RPC。
详见 [CLI 参考](CLI_REFERENCE.zh-CN.md#后台-cli-子进程)。

### 4. 本地、可检查的控制

默认保存本地会话，普通命令的环境不含模型供应商 API key。`apply_patch` 为成功的补丁持久化 checkpoint，
`/undo` 默认不会覆盖 checkpoint 后又被修改的文件。审批与沙箱是两层独立控制；发行版默认值和配置见
[CLI 参考](CLI_REFERENCE.zh-CN.md#配置与权限)。

### 5. 可自托管的共享运行时

CLI、Web UI 和 [REST/SSE 接口](../packages/http-adapter/README.md)共用同一个 Core 运行时。
可以从 TUI 将当前会话交给浏览器，也可以[自托管 Web 服务](../packages/web-ui/README.md)，接入企业微信、微信和定时任务。
这些入口不需要 DSCode 提供托管控制面，但模型请求仍会发往配置的供应商。

## 我们不做的宣传

- 不宣称 DSCode 全面优于 Claude Code 或 Codex。
- 不把并行 agent、worktree、sandbox、skills、hooks 或 MCP 说成 DSCode 独有。
- 不把低 API 价格描述成“并行免费”。
- 不把 1M context 描述成无需搜索、定点读取和 compact。
- 支持兼容模型的图片输入，但不宣称已经追平竞品的云端、IDE、多模态工作流或生态成熟度。

正确的比较方式，是在相同真实仓库任务上做 shadow eval，记录成功率、耗时、成本、安全、无关
diff 和人工接管率，而不是比较功能清单。

## 官方资料

- [DeepSeek 图片输入](https://api-docs.deepseek.com/guides/vision)
- [Claude Code 并行 agent](https://code.claude.com/docs/en/agents)
- [Claude Code subagent 与 worktree](https://code.claude.com/docs/en/sub-agents)
- [Claude Code sandbox](https://code.claude.com/docs/en/sandboxing)
- [Codex subagent](https://learn.chatgpt.com/docs/agent-configuration/subagents)
- [Codex worktree](https://learn.chatgpt.com/docs/environments/git-worktrees)
- [Codex sandbox](https://learn.chatgpt.com/docs/sandboxing)
- [Codex 认证](https://learn.chatgpt.com/docs/auth)
- [Codex 图片输入](https://learn.chatgpt.com/docs/image-inputs)
