import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const source = readFileSync(new URL("../static/chat.js", import.meta.url), "utf8");

class Element {
  children: Element[] = [];
  className = "";
  dataset: Record<string, string> = {};
  parentNode: Element | null = null;
  open = false;
  hidden = false;
  textContent = "";
  classes = new Set<string>();
  classList = { toggle: (name: string, on: boolean) => on ? this.classes.add(name) : this.classes.delete(name) };
  listeners = new Map<string, () => void>();
  setAttribute() {}
  addEventListener(name: string, listener: () => void) { this.listeners.set(name, listener); }
  append(...children: Element[]) {
    for (const child of children) {
      child.parentNode = this;
      this.children.push(child);
    }
  }
  appendChild(child: Element) { this.append(child); }
  after(child: Element) {
    const parent = this.parentNode!;
    child.parentNode = parent;
    parent.children.splice(parent.children.indexOf(this) + 1, 0, child);
  }
  remove() {
    const parent = this.parentNode;
    if (!parent) return;
    parent.children.splice(parent.children.indexOf(this), 1);
    this.parentNode = null;
  }
  replaceChildren() { for (const child of [...this.children]) child.remove(); }
  toggle(open: boolean) {
    this.open = open;
    this.listeners.get("toggle")?.();
  }
}

function section(first: string, after: string) {
  const start = (name: string) => source.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  return source.slice(start(first), start(after));
}

const { formatWorkDuration, toolLabel } = runInNewContext(`
  ${section("formatWorkDuration", "updateWorkProcess")}
  ${section("toolLabel", "ensureWorkProcess")}
  ({ formatWorkDuration, toolLabel })
`) as { formatWorkDuration: (durationMs: number) => string; toolLabel: (name: string) => string };

function harness() {
  const messages = new Element();
  const composerActivity = new Element();
  composerActivity.hidden = true;
  const composerActivityLabel = new Element();
  const observedSummaries = new Set<Element>();
  function appendRow() {
    const row = new Element();
    messages.appendChild(row);
    return row;
  }
  const state = {
    connected: true, running: false, clientId: "client", currentTurnId: null,
    currentTurnClientId: null, currentRequestKey: null as string | null,
    workingPhase: "processing", workingSeconds: null as number | null,
    historyLastTurn: null as unknown, historyTurnPendingBinding: false,
    liveTurn: null as unknown,
  };
  const handlers = runInNewContext(`
    ${source.match(/const WORKING_PHASE_LABELS = \{[^}]+\};/)?.[0]}
    let observedWorkSummary = null, workSummaryVisible = true;
    ${section("discardLiveTurn", "renderStatus")}
    ${section("setConnection", "closeModal")}
    ${section("onTurn", "modalButton")}
    ${section("renderHistoryMessage", "renderHistory")}
    ${section("showPendingSubmission", "recoverMissingSession")}
    function renderStatus() { updateWorkProcess(state.liveTurn); }
    ({ onTurn, handleToolEvent, renderHistoryMessage, finishHistoricalWorkProcess,
       setConnection, showPendingSubmission, renderStatus, discardLiveTurn, handleWorkSummaryVisibility })
  `, {
    state, messagesElement: messages, document: { createElement: () => new Element() },
    composerActivity, composerActivityLabel,
    workSummaryObserver: {
      observe: (element: Element) => observedSummaries.add(element),
      unobserve: (element: Element) => observedSummaries.delete(element),
    },
    appendUserTimelineMessage: appendRow,
    appendMessage: (_role: string, text: string) => ({ row: appendRow(), text }),
    afterContentChange() {}, ensureTimeSeparator() {}, appendSystemNotice() {}, appendArtifactResult() {},
    closeModal() {}, updateComposer() {}, focusMessageInput() {}, connectionBanner: new Element(),
  });
  const card = () => messages.children.find((element) => element.className === "work-process");
  const summary = () => card()?.children[0]?.children.map((element) => element.textContent);
  const rows = () => card()?.children.find((element) => element.className === "work-steps")?.children ?? [];
  const steps = () => rows().map((row) => row.children[0]!.children[0]!.children.map((element) => element.textContent));
  const turn = (status: string, message?: string, durationMs?: number) =>
    handlers.onTurn({ turnId: "turn", clientId: "client", status, message, durationMs });
  function tool(phase: string, toolCallId: string, name: string, fields = {}) {
    handlers.handleToolEvent({ turnId: "turn", phase, toolCallId, name, ...fields });
  }
  const activity = () => composerActivity.hidden ? null : composerActivityLabel.textContent;
  function reportSummaryVisibility(isIntersecting: boolean, target = [...observedSummaries][0]) {
    handlers.handleWorkSummaryVisibility([{ target, isIntersecting }]);
  }
  return { state, messages, handlers, appendRow, card, summary, rows, steps, turn, tool, activity, composerActivity, observedSummaries, reportSummaryVisibility };
}

it("shows feedback immediately and removes the work card after a tool-free turn", () => {
  const { handlers, card, appendRow, summary, turn } = harness();
  handlers.showPendingSubmission("question", appendRow());
  expect(summary()).toEqual(["正在发送", ""]);
  expect(card()?.open).toBe(false);
  turn("running", "question");
  expect(summary()).toEqual(["理解问题", ""]);
  turn("completed");
  expect(card()).toBeUndefined();
});

it("keeps ordered calls, tracks overlapping work, and lazily shows tool details", () => {
  const { state, card, summary, rows, steps, turn, tool } = harness();
  turn("running", "question");
  state.workingPhase = "executing";
  tool("started", "script", "codemode", { args: { code: "read files" } });
  tool("started", "sub", "read", { parentToolCallId: "script", args: { path: "<b>file</b>" } });
  expect(summary()).toEqual(["正在读取文件", "2 项操作"]);
  expect(rows().map((row) => row.classes.has("is-running"))).toEqual([true, true]);
  const sub = rows()[1]!.children[0]!;
  const body = sub.children[1]!;
  tool("updated", "sub", "read", { parentToolCallId: "script", partialResult: "halfway" });
  expect(body.children).toHaveLength(0);
  card()!.toggle(true);
  sub.toggle(true);
  expect(body.children[0]?.children.map((element) => element.textContent)).toEqual(["工具", "read"]);
  const args = body.children.find((element) => element.className === "work-tool-args");
  expect(body.children.slice(1).filter((element) => element !== args).map((element) => element.textContent)).toEqual([
    "参数", "最新进度", "halfway",
  ]);
  const field = args?.children[0];
  expect([field?.children[0]?.children[0]?.textContent, field?.children[1]?.children[0]?.textContent]).toEqual([
    "path", '"<b>file</b>"',
  ]);
  tool("completed", "sub", "read", { isError: true, result: "read failed" });
  expect(rows().map((row) => row.classes.has("is-running"))).toEqual([true, false]);
  expect(body.children.map((element) => element.textContent).slice(-2)).toEqual(["结果", "read failed"]);
  expect(summary()?.[0]).toBe("正在运行脚本");
  tool("completed", "script", "codemode", { result: "done" });
  tool("started", "retry", "read");
  tool("completed", "retry", "read", { result: "ok" });
  turn("completed");
  expect(summary()).toEqual(["已完成", "3 项操作"]);
  expect(steps()).toEqual([["运行脚本", "已完成"], ["读取文件", "失败"], ["读取文件", "已完成"]]);
  expect(rows().map((row) => row.classes.has("is-nested"))).toEqual([false, true, false]);
  expect(rows()[1]?.classes.has("is-error")).toBe(false);
  expect(card()?.open).toBe(true);
  sub.toggle(false);
  expect(body.children).toHaveLength(0);
});

it("preserves multiline argument text and field order", () => {
  const { rows, turn, tool } = harness();
  turn("running", "question");
  const args = { cmd: "printf '%s\\n' '<done>'\n  pnpm test", timeout_ms: 120_000, options: { enabled: true } };
  tool("started", "cmd", "exec_command", { args });
  const details = rows()[0]!.children[0]!;
  details.toggle(true);
  const list = details.children[1]!.children.find((element) => element.className === "work-tool-args")!;
  expect(list.children.map((field) => field.children.map((entry) => entry.children[0]!.textContent)))
    .toEqual([["cmd", args.cmd], ["timeout_ms", "120000"], ["options", JSON.stringify(args.options, null, 2)]]);
});

it("renders matching result text live and from history, even with structured content", () => {
  const content = [
    { type: "text", text: "<done>\n  literal \\n" },
    { type: "text", text: "status: completed\nexit_code: 0" },
  ];
  const text = "<done>\n  literal \\n\nstatus: completed\nexit_code: 0";
  const live = harness();
  live.turn("running", "question");
  live.tool("completed", "id", "example", { result: { content, structuredContent: { count: 3 } } });

  const history = harness();
  history.handlers.renderHistoryMessage({ role: "toolResult", toolCallId: "id", toolName: "example", content }, null);

  for (const view of [live, history]) {
    const details = view.rows()[0]!.children[0]!;
    details.toggle(true);
    expect(details.children[1]?.children.slice(-2).map((element) => element.textContent)).toEqual([
      "结果", text,
    ]);
  }
});

const image = { type: "image", mimeType: "image/png", data: "AAAA" };
it.each([
  { name: "read", result: { content: [{ type: "text", text: "Read image file [image/png]" }, image], structuredContent: image }, expected: "Read image file [image/png]" },
  { name: "read", result: { content: [{ type: "text", text: "Read image file shots/a.png [image/png]" }, image], structuredContent: image }, expected: "Read image file shots/a.png [image/png]" },
  { name: "example", result: { content: [image], structuredContent: image }, expected: "图片结果" },
  { name: "example", result: { content: [{ type: "text", text: "" }], structuredContent: { count: 3 } }, expected: '{\n  "count": 3\n}' },
])("displays $expected for $name", ({ name, result, expected }) => {
  const { rows, turn, tool } = harness();
  turn("running", "question");
  tool("completed", "id", name, { result });
  const details = rows()[0]!.children[0]!;
  details.toggle(true);
  expect(details.children[1]!.children.slice(1).map((element) => element.textContent)).toEqual(["结果", expected]);
});

it("uses the duration from the completed event rather than the last running counter", () => {
  const { state, summary, turn, tool } = harness();
  turn("running", "question");
  state.workingSeconds = 99;
  tool("completed", "cmd", "exec_command", { result: "done" });
  expect(summary()?.[1]).toBe("1 项操作 · 99 秒");
  turn("completed", undefined, 36_999);
  expect(summary()).toEqual(["已完成", "1 项操作 · 36 秒"]);
});

it("formats elapsed time below a second and across minute and hour boundaries", () => {
  expect([0, 999, 128_900, 3_661_000].map(formatWorkDuration)).toEqual([
    "< 1 秒", "< 1 秒", "2 分 8 秒", "1 小时 1 分 1 秒",
  ]);
});

it("shows the persisted entry-based duration on the rebuilt work card", () => {
  const { handlers, summary } = harness();
  let context = null;
  for (const message of [
    { role: "user", content: [{ type: "text", text: "question" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "cmd", name: "exec_command", arguments: {} }] },
    { role: "toolResult", toolCallId: "cmd", toolName: "exec_command", content: [] },
    { role: "assistant", content: [{ type: "text", text: "Done" }], turnDurationMs: 128_000 },
  ]) context = handlers.renderHistoryMessage(message, context);
  handlers.finishHistoricalWorkProcess(context);
  expect(summary()).toEqual(["已完成", "1 项操作 · 2 分 8 秒"]);
});

it("continues showing live activity above the composer only when the current summary is out of view", () => {
  const { state, handlers, summary, turn, tool, activity, composerActivity, observedSummaries, reportSummaryVisibility } = harness();
  turn("running", "question");
  const observed = [...observedSummaries][0]!;
  expect(activity()).toBeNull();
  reportSummaryVisibility(false);
  expect(activity()).toBe("理解问题");
  expect(composerActivity.classes.has("is-working")).toBe(true);
  state.workingPhase = "executing";
  state.workingSeconds = 18;
  tool("started", "search", "web_search");
  expect(activity()).toBe("正在搜索网页");
  expect(summary()?.[1]).toBe("1 项操作 · 18 秒");
  tool("completed", "search", "web_search", { result: "done" });
  state.workingPhase = "processing";
  handlers.renderStatus();
  expect(activity()).toBe("正在处理");
  state.currentRequestKey = "ui";
  handlers.renderStatus();
  expect(activity()).toBe("等待你的操作");
  expect(composerActivity.classes.has("is-working")).toBe(false);
  state.currentRequestKey = null;
  handlers.setConnection(false);
  expect(activity()).toBe("正在重新连接");
  expect(composerActivity.classes.has("is-working")).toBe(false);
  handlers.setConnection(true);
  expect(composerActivity.classes.has("is-working")).toBe(true);
  reportSummaryVisibility(true);
  expect(activity()).toBeNull();
  reportSummaryVisibility(false);
  turn("completed");
  expect(observedSummaries.size).toBe(0);
  reportSummaryVisibility(false, observed);
  expect(activity()).toBeNull();
});

it("clears the fallback and observation when an optimistic turn is discarded", () => {
  const { handlers, appendRow, activity, observedSummaries, reportSummaryVisibility } = harness();
  handlers.showPendingSubmission("question", appendRow());
  reportSummaryVisibility(false);
  expect(activity()).toBe("正在发送");
  handlers.discardLiveTurn();
  expect(observedSummaries.size).toBe(0);
  expect(activity()).toBeNull();
});

it("names known tools and distinguishes unknown MCP and extension tools", () => {
  const tools = ["ls", "write", "write_stdin", "web_search", "web_image_search", "web_fetch", "mcp__example__custom", "custom_extension_tool"];
  expect(tools.map(toolLabel)).toEqual([
    "查看文件夹", "保存文件", "查看进度", "搜索网页", "搜索图片", "读取网页", "使用工具", "执行操作",
  ]);
});

it("does not report a pre-disconnect call as active after reconnecting without replay", () => {
  const { handlers, state, summary, steps, turn, tool } = harness();
  turn("running", "question");
  state.workingPhase = "executing";
  tool("started", "cmd", "exec_command");
  expect(summary()?.[0]).toBe("正在执行命令");
  handlers.setConnection(false);
  expect(summary()?.[0]).toBe("正在重新连接");
  handlers.setConnection(true);
  expect(summary()?.[0]).toBe("正在执行");
  expect(steps()).toEqual([["执行命令", "未收到结果"]]);
  tool("updated", "cmd", "exec_command", { partialResult: "running" });
  expect(steps()).toEqual([["执行命令", "进行中"]]);
  turn("aborting");
  expect(summary()?.[0]).toBe("正在停止");
  turn("aborted");
  expect(summary()).toEqual(["已停止", "1 项操作"]);
  expect(steps()).toEqual([["执行命令", "未收到结果"]]);
});

it("rebuilds a single work card from history and identifies missing nested results", () => {
  const { handlers, state, messages, summary, rows, steps, turn, tool } = harness();
  let context = null;
  for (const message of [
    { role: "user", content: [{ type: "text", text: "question" }] },
    { role: "assistant", content: [{ type: "text", text: "I'll check." },
      { type: "toolCall", id: "root", name: "codemode", arguments: { code: "script" } }] },
    { role: "toolResult", toolCallId: "root", toolName: "codemode", content: [{ type: "text", text: "result" }],
      nestedCalls: { complete: false, calls: [{ id: "sub", name: "read", status: "unfinished", argumentsBytes: 9000 }] } },
  ]) context = handlers.renderHistoryMessage(message, context);
  handlers.finishHistoricalWorkProcess(context);
  expect(summary()).toEqual(["工作过程", "2 项操作"]);
  expect(steps()).toEqual([["运行脚本", "已完成"], ["读取文件", "未收到结果"]]);
  expect(rows().map((row) => row.classes.has("is-nested"))).toEqual([false, true]);
  const sub = rows()[1]!.children[0]!;
  sub.toggle(true);
  expect(sub.children[1]!.children.map((row) => row.children.map((element) => element.textContent))).toEqual([
    ["工具", "read"], ["参数", "历史未保留参数（9000 字节）"], ["备注", "子操作的完整结果未写入历史。"],
  ]);
  state.historyLastTurn = context;
  state.historyTurnPendingBinding = true;
  turn("running", "question");
  expect(messages.children).toHaveLength(3);
  tool("completed", "root", "codemode", { result: "done" });
  expect(rows()).toHaveLength(2);
});
