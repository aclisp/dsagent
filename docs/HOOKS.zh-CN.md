# Hooks 指南

[English](HOOKS.md) · [CLI 参考](CLI_REFERENCE.zh-CN.md)

在 `$DSCODE_HOME/hooks.json`（默认 `~/.dscode/hooks.json`）或可信项目的 `.dscode/hooks.json` 中配置。
全局 hooks 先于项目 hooks 执行。改完配置后重启会话。

每项 hook 包含 `command`，以及可选的 `args` 和 `timeoutMs`（默认 30 秒）。参数支持 `{cwd}`、
`{payload}`（事件 JSON）和 `{tool}`（有工具名时）。Hooks 在 Agent 所在主机上执行，遵循当前沙箱和网络策略。
独立版支持内置 hook runner，但 `command` 指定的可执行程序仍需单独提供。

## 改写用户输入

`input` hook 在展开 Skill 或模板之前收到 `{ "event": "input", "text": "…" }`，包括 CLI 和 RPC 中排队的
用户消息。扩展生成的输入和由扩展直接处理的命令不会触发它。

例如，在 `.dscode/hooks.json` 中写入：

```json
{
  "hooks": {
    "input": [
      { "command": "node", "args": ["{cwd}/append-input.cjs", "{payload}"] }
    ]
  }
}
```

在工作区创建 `append-input.cjs`：

```js
const { text } = JSON.parse(process.argv[2]);
process.stdout.write(`${text}\n\n请用中文回复。`);
```

向 stdout 输出完整的替换文本；空输出或只有空白字符时保留原文。非空输出原样交给后续 hooks。诊断信息写到
stderr。若 hook 失败、超时或输出被截断，Pi 会报告错误，并保留进入 hook runner 前的输入。
Hook 不能修改附件或投递方式。

## 记录工具调用

```json
{
  "hooks": {
    "afterTool": [
      { "command": "node", "args": ["{cwd}/log-tool.cjs", "{payload}"] }
    ]
  }
}
```

在工作区创建 `log-tool.cjs`：

```js
const fs = require("node:fs");
const event = JSON.parse(process.argv[2]);
fs.appendFileSync("tool-calls.jsonl", JSON.stringify({ timestamp: new Date().toISOString(), ...event }) + "\n");
```

`beforeTool` 和 `afterTool` 都收到 `event`、`tool`、`toolCallId`、`input`，嵌套调用还会收到
`parentToolCallId`。`afterTool` 另有 `isError`，但不包含工具返回的文本、图片或结构化结果。Pi 在
`beforeTool` 前校验参数；`beforeTool` 失败会阻止调用，只有实际执行的调用才会触发 `afterTool`。
**工具参数不会脱敏或截断。** 请保护日志，并选择当前沙箱可写的位置。

## 本轮工作结束时通知

例如，在 macOS 上播放提示音：

```json
{
  "hooks": {
    "completed": [
      { "command": "/usr/bin/afplay", "args": ["/System/Library/Sounds/Glass.aiff"] }
    ]
  }
}
```

`completed` 在一轮自动执行结束后运行一次，包括自动重试、压缩恢复和排队续跑。成功和最终失败都会触发，
用户主动中断时不触发。Payload 只有 `{ "event": "completed" }`，不含输入、输出或结果分类。

## 等待 UI 提示时通知

用 `uiPromptStart` 显示提醒，用 `uiPromptEnd` 清除它。例如，用同一个程序处理开始和结束事件：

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

Payload 包含 `event`、`promptId`、`kind`（`confirm`、`select`、`input`、`editor` 或 `custom`）、
`mode`（`tui`、`rpc`、`json` 或 `print`）和可选的 `title`。用 `promptId` 标识提醒，不要用 `{cwd}`
或标题。重叠的对话框共享同一对开始和结束事件。

这些 hook 只覆盖会话启动后的阻塞式提示，不包括启动时的项目信任对话框和子进程的 stdin 等待。通知在
Agent 主机执行，不会在远程浏览器或 RPC 客户端上播放。脚本可检查 `mode`，只在 TUI 通知。

结束事件只表示不再等待，**不表示用户同意了操作**。Hook 输出不会回答提示，失败也不会拦截提示。
同一会话的开始和结束命令按顺序执行，不随当前轮次取消；退出或崩溃后不保证清理完成。请将清理操作设计为幂等。
