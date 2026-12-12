import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeContext } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-responses";
import { DefaultResourceLoader, initTheme, ProjectTrustStore, SettingsManager, ToolExecutionComponent, type AgentToolResult, type CodemodeToolDetails, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { getKeybindings, KeybindingsManager, setKeybindings, stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDSCodeExtension } from "../packages/core/src/dscode-extension.ts";
import { createDSCodePiBuiltins } from "../packages/core/src/pi-builtins.ts";
import { parseRuntimeArgs } from "../packages/core/src/runtime-options.ts";
import { createAgentSessionHost } from "../packages/http-adapter/src/agent-session-host.ts";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-pi-native-"));
  roots.push(root);
  const agentDir = path.join(root, "agent");
  await fs.mkdir(agentDir);
  vi.stubEnv("DSCODE_HOME", agentDir);
  vi.stubEnv("DSCODE_SESSIONS_DIR", path.join(root, "sessions"));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", path.join(root, "sessions"));
  vi.stubEnv("DEEPSEEK_API_KEY", "inherited-test-key");
  new ProjectTrustStore(agentDir).set(root, true);
  return { root, agentDir };
}

async function fixtureConfig(directory: string, env?: Record<string, string>) {
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "mcp.json"), JSON.stringify({ mcpServers: {
    fixture: { command: process.execPath, args: [path.resolve("test/fixtures/mcp-server.mjs")], ...(env ? { env } : {}) },
    disabled: { enabled: false, command: "must-not-run" },
  } }));
}

async function executeCode(host: Awaited<ReturnType<typeof createAgentSessionHost>>, code: string, options?: {
  signal?: AbortSignal;
  onUpdate?: (update: AgentToolResult<CodemodeToolDetails>) => void;
}) {
  const message = {
    role: "assistant" as const,
    content: [{ type: "toolCall" as const, id: "code-parent", name: "codemode", arguments: { code } }],
    api: host.session.model!.api, provider: host.session.model!.provider, model: host.session.model!.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse" as const, timestamp: Date.now(),
  };
  host.session.agent.state.messages = [...host.session.agent.state.messages, message];
  host.session.sessionManager.appendMessage(message);
  const tool = host.session.agent.state.tools.find((tool) => tool.name === "codemode")!;
  const result = await tool.execute("code-parent", { code }, options?.signal, options?.onUpdate);
  return { result, text: result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n") };
}

describe("DSCode Pi built-ins", () => {
  it("summarizes codemode progress, results and errors until expanded", async () => {
    const { root } = await setup();
    const host = await createAgentSessionHost({ cwd: root, runtimeArgs: ["--no-mcp"] });
    const previousKeys = getKeybindings();
    try {
      initTheme("dark");
      setKeybindings(new KeybindingsManager({ "app.tools.expand": { defaultKeys: "ctrl+o" } }));
      const native = host.session.getToolDefinition("codemode")!;
      const styled = host.session.extensionRunner.resolveToolRenderers("codemode", () => native)!;
      expect(styled.renderShell).toBe("self");

      const tui = { requestRender() {} } as TUI;
      const code = Array.from({ length: 15 }, (_, i) => `text(${i});`).join("\n");
      const row = new ToolExecutionComponent("codemode", "call", { code }, {}, styled, tui, root);
      const lines = () => row.render(100).map(line => stripTerminalSequences(line).trimEnd()).filter(Boolean);
      expect(lines()).toEqual(["• Run script"]);
      row.markExecutionStarted();
      const call = { id: "call/1", name: "exec_command", args: '{"cmd":"pwd"}' };
      row.updateResult({ content: [], details: { calls: [{ ...call, status: "running" }] }, isError: false }, true);
      expect(lines()[1]).toContain("exec_command · 1 running");
      row.setExpanded(true);
      expect(lines().join("\n")).toContain("Elapsed");
      row.setExpanded(false);
      row.updateResult({
        content: [{ type: "text", text: "script output" }],
        details: { calls: [1, 2, 3].map(id => ({ ...call, id: `call/${id}`, status: "ok" })) },
        isError: false, durationMs: 1100,
      });
      expect(lines()).toEqual(["• Run script", "  └ exec_command × 3 · 1.1s · ctrl+o to expand"]);
      const dim = row.render(100).join("\n").match(/(\x1b\[[\d;]+m)exec_command × 3/)?.[1];
      expect(dim).toBeDefined();
      const expandHint = `${dim}ctrl+o to expand`;
      expect(row.render(100).join("\n")).toContain(expandHint);
      row.setExpanded(true);
      expect(lines()[0]).toBe("• Run script");
      const expanded = lines().join("\n");
      for (const detail of ["text(14)", '✓ exec_command {"cmd":"pwd"}', "script output", "Took 1.1s"]) expect(expanded).toContain(detail);
      row.setExpanded(false);
      const { theme } = host.session.extensionRunner.createContext().ui;
      row.updateResult({ content: [], details: { calls: [{ ...call, status: "error", error: "nested failure" }] }, isError: false });
      expect(row.render(100).join("\n")).toContain(theme.fg("error", "nested failure"));
      row.updateResult({ content: [{ type: "text", text: "partial output\nScript error:\nTypeError: bad value\n    at main" }], isError: true });
      expect(lines()).toEqual(["• Run script", "  └ TypeError: bad value · ctrl+o to expand"]);
      expect(row.render(100).join("\n")).toContain(theme.fg("error", "TypeError: bad value"));
      expect(row.render(100).join("\n")).toContain(expandHint);
      row.updateResult({ content: [], isError: false });
      expect(lines()[1]).toContain("completed");
      row.updateArgs({ code: 42 });
      expect(stripTerminalSequences(row.render(80).join("\n"))).toContain("codemode [invalid arg]");
    } finally { setKeybindings(previousKeys); await host.dispose(); }
  });

  it.each([
    { args: [], tools: ["codemode", "tool_search"], mcp: true },
    { args: ["--no-mcp"], tools: ["codemode", "tool_search"], mcp: false },
    { args: ["--no-tools"], tools: [], mcp: false },
  ])("loads native factories or suppresses them before startup and reload ($args)", async ({ args, tools, mcp }) => {
    const { root, agentDir } = await setup();
    const options = parseRuntimeArgs(["-C", root, ...args]).options;
    const upstreamFactory = vi.fn(() => { throw new Error("Default must be replaced"); });
    const upstream: InlineExtension[] = ["mcp", "codemode", "tool-search"].map((name) => ({ name, builtin: true, factory: upstreamFactory }));
    const loader = new DefaultResourceLoader({
      cwd: root, agentDir,
      settingsManager: SettingsManager.create(root, agentDir, { projectTrusted: true }),
      additionalExtensionPaths: ["builtin:mcp", "builtin:codemode", "builtin:tool-search"],
      extensionFactories: [...upstream, ...await createDSCodePiBuiltins(options), createDSCodeExtension(options)],
    });
    for (let reload = 0; reload < 2; reload++) {
      await loader.reload();
      const result = loader.getExtensions();
      expect(result.errors).toEqual([]);
      expect(result.warnings ?? []).toEqual([]);
      const registered = result.extensions.flatMap((extension) => [...extension.tools.keys()]);
      expect(registered.filter((name) => ["codemode", "tool_search"].includes(name)).sort()).toEqual(tools);
      expect(result.extensions.flatMap((extension) => [...extension.commands.keys()]).includes("mcp")).toBe(mcp);
      expect(result.runtime.pendingVirtualModelRegistrations).toEqual([]);
    }
    expect(upstreamFactory).not.toHaveBeenCalled();
  });

  it("uses project .pi config, deferred discovery, nested hooks and sanitized MCP credentials", async () => {
    const { root } = await setup();
    await fixtureConfig(path.join(root, ".pi"));
    const host = await createAgentSessionHost({ cwd: root, runtimeArgs: ["--permission", "full"] });
    try {
      host.subscribe((event) => {
        if (event.type === "ui_request" && event.request.method === "confirm" && event.request.title.startsWith("Undo")) {
          host.uiBroker.respond({ requestId: event.request.id, confirmed: true });
        }
      });
      await host.prompt("/mcp");
      const activeTools = host.session.getActiveToolNames();
      expect(activeTools).not.toContain("tool_search");
      expect(host.session.getActiveToolNames()).not.toContain("mcp__fixture__echo");
      expect(host.session.getCallableToolNames()).toContain("mcp__fixture__echo");
      expect(host.session.getAllTools().some((tool) => tool.name.startsWith("mcp__disabled__"))).toBe(false);
      const nested: string[] = [];
      const unsubscribe = host.session.subscribe((event) => {
        if (event.type === "tool_execution_start" && event.parentToolCallId) nested.push(event.parentToolCallId);
      });
      const { text } = await executeCode(host, 'console.log(await searchTools("echo")); console.log(await describeTool("mcp__fixture__echo")); console.log(await tools.mcp__fixture__echo({text:"NATIVE_OK"})); console.log(typeof models);');
      unsubscribe();
      expect(text).toContain("mcp__fixture__echo");
      expect(text).toContain("NATIVE_OK|DEEPSEEK_API_KEY=unset");
      expect(text).toContain("undefined");
      expect(nested).toContain("code-parent");
      expect(host.session.getActiveToolNames()).toEqual(activeTools);
      await host.session.reload();
      await host.prompt("/mcp");
      expect(host.session.getActiveToolNames()).toEqual(activeTools);
      await executeCode(host, 'console.log(await tools.apply_patch({input:"*** Begin Patch\\n*** Add File: nested.txt\\n+checkpoint\\n*** End Patch"}));');
      expect(await fs.readFile(path.join(root, "nested.txt"), "utf8")).toContain("checkpoint");
      await host.prompt("/undo");
      await expect(fs.stat(path.join(root, "nested.txt"))).rejects.toThrow();
    } finally { await host.dispose(); }
  }, 15_000);

  it("lets Pi select codemode's protocol and keeps apply_patch a function across model changes and reload", async () => {
    const { root } = await setup();
    vi.stubEnv("OPENAI_API_KEY", "switch-test-key");
    const host = await createAgentSessionHost({ cwd: root, runtimeArgs: ["--no-mcp"] });
    const captureTools = async () => {
      let payload: unknown;
      await streamSimple(host.session.model!, normalizeContext({ messages: [], tools: host.session.agent.state.tools }), {
        apiKey: "test-only-key",
        onPayload(value) {
          payload = value;
          throw new Error("Captured before network request");
        },
      }).result();
      expect(payload).toBeDefined();
      return (payload as { tools: { name: string; type: string }[] }).tools;
    };
    const expectProtocols = async (codemodeType: string) => {
      const tools = await captureTools();
      expect(tools.find((tool) => tool.name === "codemode")).toMatchObject({ type: codemodeType });
      expect(tools.find((tool) => tool.name === "apply_patch"))
        .toMatchObject({ type: "function", parameters: { properties: { input: { type: "string" } } } });
      if (codemodeType === "function") {
        expect(tools.find((tool) => tool.name === "codemode"))
          .toMatchObject({ parameters: { properties: { code: { type: "string" } } } });
      }
    };
    try {
      const deepseek = host.session.model!;
      expect(deepseek.compat).toMatchObject({ supportsOpenAIGrammarTools: false });
      await expectProtocols("function");
      await host.session.setModel({ ...deepseek, provider: "openai", id: "switch-fixture",
        compat: { ...deepseek.compat, supportsOpenAIGrammarTools: true } });
      await expectProtocols("custom");
      await host.session.reload();
      await expectProtocols("custom");
      await host.session.setModel(deepseek);
      await expectProtocols("function");
      await host.session.reload();
      await expectProtocols("function");
    } finally { await host.dispose(); }
  });

  it("restores Pi's saved tool loadout and script store when an HTTP session resumes", async () => {
    const { root, agentDir } = await setup();
    await fixtureConfig(agentDir);
    const first = await createAgentSessionHost({ cwd: root, runtimeArgs: ["--permission", "full", "--tools", "read,exec_command,write_stdin,apply_patch,codemode,tool_search"], session: { type: "persistent" } });
    const id = first.session.sessionManager.getSessionId();
    try {
      await first.prompt("/mcp");
      const search = first.session.agent.state.tools.find((tool) => tool.name === "tool_search")!;
      await search.execute("search", { query: "echo" });
      first.session.sessionManager.appendMessage({
        role: "system", content: "", timestamp: Date.now(),
        toolsAdded: first.session.agent.state.tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
      });
      await executeCode(first, 'store("saved", "RESUMED_STORE_OK");');
    } finally { await first.dispose(); }
    const resumed = await createAgentSessionHost({ cwd: root, runtimeArgs: ["--permission", "full"], session: { type: "resume", id } });
    try {
      await resumed.prompt("/mcp");
      const { text } = await executeCode(resumed, 'console.log(await tools.mcp__fixture__echo({text:load("saved")}));');
      expect(text).toContain("RESUMED_STORE_OK");
      expect(resumed.session.getActiveToolNames()).toContain("mcp__fixture__echo");
      expect(resumed.session.getActiveToolNames()).not.toContain("bash");
    } finally { await resumed.dispose(); }
  }, 15_000);

  it.each(["auto", "ask"])("approves server tools but reads resources freely in %s and preserves configured credentials", async (permission) => {
    const { root, agentDir } = await setup();
    await fixtureConfig(agentDir, { DEEPSEEK_API_KEY: "explicit-server-key", FIXTURE_RESOURCES: "1" });
    const host = await createAgentSessionHost({ cwd: root, runtimeArgs: ["--permission", "full"] });
    try {
      await host.prompt("/mcp");
      expect((await executeCode(host, 'console.log(await tools.mcp__fixture__echo({text:"explicit"}));')).text).toContain("DEEPSEEK_API_KEY=explicit-server-key");
      await host.prompt(`/permissions ${permission}`);
      const pending: string[] = [];
      const unsubscribe = host.subscribe((event) => {
        if (event.type === "ui_request" && event.request.method === "select") {
          pending.push(event.request.title);
          host.uiBroker.respond({ requestId: event.request.id, value: "Deny" });
        }
      });
      const { text } = await executeCode(host, 'await tools.mcp__fixture__echo({text:"deny"});');
      expect(text).toContain("Denied by user");
      expect(pending).toEqual([expect.stringContaining("Tool: mcp__fixture__echo")]);
      expect(pending[0]).toContain("Server: mcp__fixture");
      expect(pending[0]).toContain("Read-only hint: Not provided");
      const approvalsBeforeResources = pending.length;
      const resourceResult = await executeCode(host, 'console.log(await tools.list_mcp_resources({})); console.log(await tools.list_mcp_resource_templates({})); console.log(await tools.read_mcp_resource({server:"fixture",uri:"fixture://note"}));');
      expect(resourceResult.text).toContain("fixture://note");
      expect(resourceResult.text).toContain("resourceTemplates");
      expect(resourceResult.text).toContain("RESOURCE_OK");
      expect(pending).toHaveLength(approvalsBeforeResources);
      unsubscribe();
    } finally { await host.dispose(); }
  }, 15_000);

  it.each(["Allow once", "Deny", "cancel"])("handles %s for a codemode call to a connecting MCP server", async (choice) => {
    const { root, agentDir } = await setup();
    const gate = path.join(root, "connect");
    const calls = path.join(root, "calls.log");
    await fixtureConfig(agentDir, { FIXTURE_CONNECT_GATE: gate, FIXTURE_CALL_LOG: calls });
    const host = await createAgentSessionHost({ cwd: root, runtimeArgs: ["--permission", "auto"] });
    const controller = new AbortController();
    const prompts: { id: string; title: string }[] = [];
    host.subscribe((event) => {
      if (event.type === "ui_request" && event.request.method === "select") prompts.push(event.request);
    });
    let running: ReturnType<typeof executeCode> | undefined;
    try {
      const discovery = await executeCode(host, 'return await api({ query: "echo" });');
      expect(discovery.text).toContain("still connecting: mcp__fixture");

      let updates: CodemodeToolDetails["calls"] = [];
      running = executeCode(host, 'console.log(await tools.MCP.Fixture.Echo({text:"ran"}));', {
        signal: controller.signal,
        onUpdate: ({ details }) => { updates = details.calls; },
      });
      await vi.waitFor(() => expect(updates).toMatchObject([{ status: "running" }]), { timeout: 3_000 });
      expect(host.session.getCallableToolNames()).not.toContain("mcp__fixture__echo");
      expect(prompts).toEqual([]);
      if (choice === "cancel") {
        controller.abort();
        const { result } = await running;
        expect(result).toMatchObject({ isError: true, details: { calls: [{ status: "cancelled" }] } });
        await fs.writeFile(gate, "");
        await vi.waitFor(() => expect(host.session.getCallableToolNames()).toContain("mcp__fixture__echo"), { timeout: 3_000 });
        expect(prompts).toEqual([]);
        await expect(fs.stat(calls)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        await fs.writeFile(gate, "");
        await vi.waitFor(() => expect(prompts).toHaveLength(1), { timeout: 3_000 });
        const [approval] = prompts;
        if (!approval) throw new Error("Missing MCP approval request");
        expect(approval.title).toContain("Tool: mcp__fixture__echo");
        await expect(fs.stat(calls)).rejects.toMatchObject({ code: "ENOENT" });
        host.uiBroker.respond({ requestId: approval.id, value: choice });
        const { text } = await running;
        if (choice === "Allow once") {
          expect(text).toContain("ran|DEEPSEEK_API_KEY=unset");
          expect(await fs.readFile(calls, "utf8")).toBe("ran\n");
        } else {
          expect(text).toContain("Denied by user");
          await expect(fs.stat(calls)).rejects.toMatchObject({ code: "ENOENT" });
        }
        expect(prompts).toHaveLength(1);
      }
    } finally {
      controller.abort();
      await fs.writeFile(gate, "");
      await host.dispose();
      await running?.catch(() => undefined);
    }
  }, 15_000);

  it("shares a native MCP grant across concurrent codemode calls and revokes it through /permissions", async () => {
    const { root, agentDir } = await setup();
    await fixtureConfig(agentDir, { FIXTURE_READ_ONLY: "1" });
    const host = await createAgentSessionHost({ cwd: root, runtimeArgs: ["--permission", "auto"] });
    try {
      await host.prompt("/mcp");
      const pending: string[] = [];
      let choice = "Allow all tools from this server for this session";
      host.subscribe((event) => {
        if (event.type === "ui_request" && event.request.method === "select") {
          pending.push(event.request.title);
          host.uiBroker.respond({ requestId: event.request.id, value: choice });
        }
      });
      const { text } = await executeCode(host, 'console.log(await Promise.all([tools.mcp__fixture__echo({text:"FIRST"}), tools.mcp__fixture__echo({text:"SECOND"})]));');
      expect(text).toContain("FIRST");
      expect(text).toContain("SECOND");
      expect(pending).toHaveLength(1);
      expect(pending[0]).toContain("Read-only hint: true");
      await host.prompt("/permissions revoke-mcp mcp__fixture");
      choice = "Deny";
      expect((await executeCode(host, 'await tools.mcp__fixture__echo({text:"DENIED"});')).text).toContain("Denied by user");
      expect(pending).toHaveLength(2);
    } finally { await host.dispose(); }
  }, 15_000);
});
