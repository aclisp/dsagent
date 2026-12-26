# CLI 与运行时参考

[English](CLI_REFERENCE.md)

## 登录与启动

可下载[独立可执行文件](../README.zh-CN.md#独立可执行文件推荐)，也可[从源码构建](../README.zh-CN.md#开发者从源码构建)。
独立版无需安装 Node.js、Bun 或 pnpm；与 Node.js 版的差异见[独立版运行说明](../standalone/README.md#runtime-behavior)。

```bash
dscode -C ./my-project
```

在源码仓库里启动时，改用 `pnpm dev -C ./my-project`。

DSCode 会补齐全局 `settings.json` 中缺失的模型设置，不覆盖已有值。默认供应商是 `deepseek`，其默认模型是 `deepseek-flash`。

进入终端界面（TUI）后，用 `/login` 选择供应商。新建会话时，如果没有显式指定模型，Pi 优先使用已保存且可用的默认模型；
否则从可用模型中选择。用 `/model` 切换当前模型，或用 `--provider <id> --model <id>` 覆盖本次启动的选择。

也可以在终端运行 `dscode login [provider]` 登录，用 `dscode auth status` 查看凭证来源而不显示密钥。
DeepSeek 可通过 `DEEPSEEK_API_KEY` 提供密钥，无需保存。服务地址按以下顺序选取：`--base-url`、
`DEEPSEEK_BASE_URL`、已保存的配置、`https://api.deepseek.com`。

微信服务需单独登录：运行 `dscode channels login wechat`，然后重启服务。Docker 用法和二维码参数见
[微信通道说明](../packages/wechat/README.md#登录与启用)。

## 会话与常用命令

| 用途 | 命令 |
| --- | --- |
| 继续工作区最近一次会话 | `dscode -C ./my-project --continue` |
| 选择已保存的会话 | `dscode -C ./my-project --resume` |
| 一次性输出 | `dscode -p "解释认证流程"` |
| 输出 JSONL 事件供自动化使用 | `dscode --mode json -p "运行测试"` |
| 为客户端启动无界面会话 | `dscode --mode rpc` |
| 启动不保存记录的会话 | `dscode --no-session` |

在 TUI 输入 `/` 查看可用命令，输入 `/hotkeys` 查看快捷键；运行 `dscode --help` 查看 CLI 参数和子命令。

| TUI 命令 | 用途 |
| --- | --- |
| `/new`、`/resume`、`/fork`、`/tree` | 新建或导航本地会话 |
| `/status`、`/doctor`、`/jobs` | 查看运行状态、诊断和后台任务 |
| `/permissions`、`/effort`、`/settings` | 修改会话权限、思考力度或偏好 |
| `/diff`、`/checkpoints [all]`、`/undo` | 检查修改和恢复 checkpoint |

全屏模式下，点击 `Worked for …` 行可展开已完成一轮的执行过程。`Alt+O` 切换全部过程块，`Ctrl+O`
切换可见过程里的工具输出。退出时会打印恢复命令，用它可重新打开已保存的 TUI 会话。

使用支持视觉的模型时，可直接粘贴图片，也可在 CLI 中传入 `@screenshot.png`。DeepSeek Flash 支持图片，
DeepSeek V4 Pro 只支持文本。

## 配置与权限

| 设置 | 修改位置 |
| --- | --- |
| DSCode 主目录 | `DSCODE_HOME`，或用 `--agent-dir <dir>` 覆盖本次启动 |
| TUI 和模型偏好 | `/settings` 或 `$DSCODE_HOME/settings.json` |
| 凭证存储和历史策略 | `$DSCODE_HOME/config.json`（可用 `DSCODE_CONFIG_PATH` 指定其他路径） |
| 会话存储目录 | `DSCODE_SESSIONS_DIR` |

主目录默认为 `~/.dscode`。`--agent-dir` 的相对路径以启动目录为准，不受 `-C` 影响。设置
`"history": {"persistence": "none"}` 后，新会话默认不保存记录。

`cli_auth_credentials_store` 支持 `auto`（默认）、`file` 或 `keyring`。独立版使用文件存储。系统钥匙串的
凭证在不同主目录间共享；如需隔离，请在**登录前**将各自的存储方式设为 `file`。

思考力度的优先级依次是 `--effort`（或 `--thinking`）、`DSCODE_EFFORT`、会话保存值、配置文件。
这些都未指定时，DeepSeek 默认 `max`，其他供应商默认 `medium`。Pi 的 `cacheWarming` 默认为 `idle`，
空闲续期也可能计费；在 `settings.json` 中设为 `"streaming"` 可仅在运行期间续期，设为 `"off"` 可关闭。

**权限决定何时询问；沙箱决定命令实际上能访问什么。**

| 权限 | 行为 |
| --- | --- |
| `ask` | 命令、写入和外部 MCP 工具调用逐项审批 |
| `auto`（默认） | 常规操作自动执行，敏感操作仍需审批 |
| `full` | 跳过审批，允许访问宿主机文件系统和网络 |

`auto` 模式下，破坏性命令判定是启发式检查，不是安全边界。

Node.js 版默认使用 `workspace-write`，命令默认不能联网。**独立版默认使用 `danger-full-access`，
允许访问宿主机和网络，但仍保留默认的 `auto` 审批。** 如需隔离，可在有可用后端时显式指定
`--sandbox workspace-write`。请求的后端不可用时，命令会失败，不会静默回退到宿主机。
详见[独立版运行说明](../standalone/README.md#runtime-behavior)和 [Windows 沙箱指南](WINDOWS_SANDBOX.md)。

`--network` 可为本次运行开放命令网络访问，无需切换到 `full`。在 TUI 中也可以为某条命令临时或按会话授权
联网或宿主机访问。只在可信工作区使用 `-y`：它会信任项目资源、跳过审批并关闭沙箱。

TUI 恢复会话时会沿用上次的权限模式、沙箱和联网设置。

## Web 交接

用 `/web` 在浏览器中接续当前已保存的会话，用 `/web status` 查看网址和服务状态，用 `/tui` 停止服务并接回
会话。交接要求 Agent 空闲且没有运行中的 `/jobs`。服务依赖 TUI 进程，请保持它运行；两个界面不会实时同步。

默认监听 `127.0.0.1:8899`。要从同一局域网的其他设备访问，用宿主机的局域网地址设置浏览器访问源：

```text
/web --host 0.0.0.0 --url http://192.168.1.20:8899
```

生成的网址就是访问凭据，请勿公开。远程访问时使用 HTTPS 反向代理，并通过 `--url` 指定其访问源。

浏览器可以发起审批，IM 和定时任务无法取得新的审批。详见 [Web UI 指南](../packages/web-ui/README.md#temporary-service-from-the-tui)
和[交接网络配置](decisions/0007-tui-web-session-handoff.md#6-networking-and-persistent-preferences)。

## 扩展与自动化

- **MCP：** 使用 `/mcp` 或 `dscode mcp --help`。全局配置在 `$DSCODE_HOME/mcp.json`，可信项目配置在
  `.pi/mcp.json`。用 `--no-mcp` 跳过 MCP，用 `--no-tools` 禁用所有工具。`auto` 和 `ask` 下，服务器定义的
  工具需审批，服务器的只读提示不会自动授权。用 `/permissions` 查看授权，用
  `/permissions revoke-mcp <tool-or-server-namespace|all>` 撤销授权。
- **网页工具：** 允许联网且配置 DeepSeek 凭证后，可通过 codemode 的 `searchTools()` 或 `describeTool()`
  发现 `web_search`、`web_image_search` 和 `web_fetch`。文搜图只返回图片链接和来源信息，不下载图片。
  请求由 DeepSeek 计费。`config.json` 中的 `web_snapshots.retention_days`
  控制磁盘快照保留天数（默认 30 天，`0` 禁用清理）。详见 [Core 运行时指南](../packages/core/README.md)。
- **Skills 和 Hooks：** 项目 skills 可放在 `.agents/skills/`。自定义输入、工具日志和通知见 [Hooks 指南](HOOKS.zh-CN.md)。
- **IDE 和其他客户端：** 见 [Core SDK](../packages/core/README.md) 和 [VS Code 扩展](../editors/vscode/README.md)。

### 后台 CLI 子进程

一次性任务见[委派 Skill](../deploy/default-skills/dscode-delegate/SKILL.md)；需要追问或审批时见
[RPC 指南](../deploy/default-skills/dscode-delegate/references/rpc.md)。Docker 已包含该 Skill；其他安装方式
可将整个目录复制到 `$DSCODE_HOME/skills/`。

托管子进程使用自己的模型、权限、沙箱和网络设置，不继承父进程的沙箱，但启动仍走父会话的审批流程。
子进程默认与父进程共用工作区，且不能再启动托管子进程。用 `/jobs` 查看运行中的任务。
