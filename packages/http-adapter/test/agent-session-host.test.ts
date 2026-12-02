import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PersistedSessionAlreadyExistsError,
  PersistedSessionNotFoundError,
  createAgentSessionHost,
  parseHttpRuntimeArgs,
} from "../src/agent-session-host.ts";
import { toHttpSessionMessages } from "../src/session-messages.ts";
import { createHttpUiBroker, type HttpUiBrokerEvent } from "../src/ui-broker.ts";

const ENV_KEYS = [
  "DSCODE_HOME",
  "DSCODE_SESSIONS_DIR",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "DSCODE_PERMISSION",
  "DSCODE_EFFORT",
] as const;
const originalEnvironment = new Map(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);
const temporaryRoots: string[] = [];

afterEach(async () => {
  for (const key of ENV_KEYS) {
    const value = originalEnvironment.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await Promise.all(
    temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("createAgentSessionHost", { concurrent: false }, () => {
  it("creates and disposes an in-process DSCode session without provider calls", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-http-adapter-"));
    temporaryRoots.push(root);
    const workspace = path.join(root, "workspace");
    await fs.mkdir(workspace);
    process.env.DSCODE_HOME = path.join(root, "home");
    process.env.DSCODE_SESSIONS_DIR = path.join(root, "sessions");

    const broker = createHttpUiBroker();
    const events: HttpUiBrokerEvent[] = [];
    const host = await createAgentSessionHost({
      cwd: workspace,
      runtimeArgs: [
        "--provider",
        "deepseek",
        "--model",
        "deepseek-v4-flash",
        "--effort",
        "high",
        "--permission",
        "auto",
      ],
      uiBroker: broker,
    });
    host.subscribe((event) => events.push(event));

    try {
      expect(host.session.model).toMatchObject({
        provider: "deepseek",
        id: "deepseek-v4-flash",
      });
      expect(host.session.sessionManager.isPersisted()).toBe(false);
      expect(host.session.extensionRunner.hasUI()).toBe(true);
      expect(host.session.getActiveToolNames()).toEqual(
        ["read", "exec_command", "write_stdin", "apply_patch", "codemode"],
      );
      expect(host.session.getAllTools().some((tool) => tool.name === "delegate")).toBe(false);
      expect(
        events.some(
          (event) => event.type === "ui_event" && event.event.method === "status",
        ),
      ).toBe(true);
      expect(
        events.some(
          (event) => event.type === "ui_event" && event.event.method === "title",
        ),
      ).toBe(true);
      const activeTools = host.session.getActiveToolNames();
      const entriesBefore = host.session.sessionManager.getEntries().length;
      for (const [prompt, command] of [
        ["/clear", "clear"],
        ["/base-url", "base-url"],
        ["/base-url https://example.com", "base-url"],
      ] as const) {
        await expect(host.prompt(prompt)).rejects.toThrow(
          `Session command /${command} is not supported`,
        );
      }
      expect(host.session.getActiveToolNames()).toEqual(activeTools);
      expect(host.session.sessionManager.getEntries()).toHaveLength(entriesBefore);
      await host.prompt("/permissions");
      await host.prompt("/permissions invalid");
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: "ui_event",
          event: expect.objectContaining({ message: expect.stringContaining("available modes: ask|auto|full") }),
        }),
        expect.objectContaining({
          type: "ui_event",
          event: expect.objectContaining({ message: "Expected /permissions ask|auto|full or /permissions revoke-mcp <tool-or-server-namespace|all>" }),
        }),
      ]));
      await host.prompt("/permissions ask");
      await host.prompt("/permissions auto");
      await expect(host.prompt("/status")).resolves.toBeUndefined();
      await expect(host.prompt("/doctor")).resolves.toBeUndefined();

      const firstDispose = host.dispose();
      const secondDispose = host.dispose();
      expect(secondDispose).toBe(firstDispose);
      await firstDispose;
      await expect(host.prompt("Do not run")).rejects.toThrow("disposed");
    } finally {
      await host.dispose();
    }
  });

  it.each([
    { settings: {}, env: undefined, flags: [], expected: "max" },
    { settings: { defaultThinkingLevel: "low" }, env: undefined, flags: [], expected: "low" },
    { settings: { defaultThinkingLevel: "low", modelThinkingLevels: { "deepseek/deepseek-flash": "high" } }, env: undefined, flags: [], expected: "high" },
    { settings: { defaultThinkingLevel: "high", modelThinkingLevels: { "deepseek/deepseek-flash": "max" } }, env: "low", flags: [], expected: "low" },
    { settings: { defaultThinkingLevel: "low" }, env: "max", flags: ["--effort", "high"], expected: "high" },
    { settings: { defaultThinkingLevel: "low" }, env: "max", flags: ["--thinking", "high"], expected: "high" },
  ])("resolves new-session effort by CLI, environment, model, global, then provider ($expected)", async ({ settings, env, flags, expected }) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-effort-"));
    temporaryRoots.push(root);
    const home = path.join(root, "home");
    await fs.mkdir(home);
    process.env.DSCODE_HOME = home;
    process.env.DSCODE_SESSIONS_DIR = path.join(root, "sessions");
    if (env === undefined) delete process.env.DSCODE_EFFORT;
    else process.env.DSCODE_EFFORT = env;
    await fs.writeFile(path.join(home, "settings.json"), JSON.stringify({ cacheWarming: "off", ...settings }));
    const host = await createAgentSessionHost({
      cwd: root,
      runtimeArgs: ["--provider", "deepseek", "--model", "deepseek-flash", "--no-mcp", ...flags],
    });
    try {
      expect(host.session.thinkingLevel).toBe(expected);
      // Applying defaults must not rewrite the user's effort preferences.
      const saved = JSON.parse(await fs.readFile(path.join(home, "settings.json"), "utf8"));
      expect(saved.defaultThinkingLevel).toBe("defaultThinkingLevel" in settings ? settings.defaultThinkingLevel : undefined);
      expect(saved.modelThinkingLevels).toEqual("modelThinkingLevels" in settings ? settings.modelThinkingLevels : undefined);
    } finally { await host.dispose(); }
  });

  it("aborts an in-flight manual compaction and preserves session history", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-http-compaction-"));
    temporaryRoots.push(root);
    const home = path.join(root, "home");
    process.env.DSCODE_HOME = home;
    process.env.DSCODE_SESSIONS_DIR = path.join(root, "sessions");
    await fs.mkdir(home);
    await fs.writeFile(path.join(home, "settings.json"), JSON.stringify({
      compaction: { keepRecentTokens: 16 },
    }));

    const host = await createAgentSessionHost({
      cwd: root,
      runtimeArgs: ["--provider", "deepseek", "--model", "deepseek-v4-flash", "--no-mcp"],
    });
    const stream = createAssistantMessageEventStream();
    let finishRequest: (() => void) | undefined;
    let compaction: Promise<unknown> | undefined;
    let abort: Promise<void> | undefined;
    try {
      const session = host.session;
      const model = session.model!;
      await session.modelRuntime.setRuntimeApiKey(model.provider, "test-only-key");
      const assistant: AssistantMessage = {
        role: "assistant",
        content: [{ type: "text", text: "Earlier investigation and decisions. ".repeat(20) }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: "stop",
        timestamp: 2,
        usage: {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      const manager = session.sessionManager;
      manager.appendMessage({ role: "user", content: "Investigate the cancellation bug", timestamp: 1 });
      manager.appendMessage(assistant);
      manager.appendMessage({ role: "user", content: "Keep the latest request", timestamp: 3 });
      session.agent.state.messages = manager.buildSessionContext().messages;
      const entriesBefore = structuredClone(manager.getEntries());
      const messagesBefore = structuredClone(session.messages);
      const events: HttpUiBrokerEvent[] = [];
      host.subscribe((event) => events.push(event));

      let requestSignal: AbortSignal | undefined;
      finishRequest = () => {
        stream.push({
          type: "error",
          reason: "aborted",
          error: { ...assistant, content: [], stopReason: "aborted" },
        });
      };
      const providerAbort = vi.fn(finishRequest);
      session.agent.streamFunction = (_model, _context, options) => {
        requestSignal = options?.signal;
        requestSignal?.addEventListener("abort", providerAbort, { once: true });
        // Stay pending until the real session cancellation reaches the provider boundary.
        return stream;
      };
      // Handle rejection immediately, even if an assertion fails before aborting.
      compaction = session.compact().then(() => undefined, (error: unknown) => error);
      await vi.waitFor(() => expect(requestSignal).toBeDefined());
      expect(requestSignal!.aborted).toBe(false);
      expect(session.isCompacting).toBe(true);
      expect(session.isIdle).toBe(false);

      abort = host.abort();
      await vi.waitFor(() => expect(providerAbort).toHaveBeenCalledOnce());
      expect(requestSignal!.aborted).toBe(true);
      await abort;
      expect(await compaction).toEqual(new Error("Compaction cancelled"));
      expect(session.isCompacting).toBe(false);
      expect(session.isIdle).toBe(true);
      await host.waitForIdle();
      expect(manager.getEntries()).toEqual(entriesBefore);
      expect(session.messages).toEqual(messagesBefore);
      expect(events.filter((event) => event.type === "session" &&
        (event.event.type === "compaction_start" || event.event.type === "compaction_end")))
        .toEqual([
          { type: "session", event: { type: "compaction_start", reason: "manual" } },
          { type: "session", event: expect.objectContaining({
            type: "compaction_end", reason: "manual", aborted: true, willRetry: false,
          }) },
        ]);
    } finally {
      // Release the request even if abort() regresses, so failed tests cannot hang teardown.
      host.session.abortCompaction();
      finishRequest?.();
      await Promise.all([compaction, abort]);
      await host.dispose();
    }
  });

  it("creates and resumes a persistent session without changing process cwd", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-http-adapter-"));
    temporaryRoots.push(root);
    const workspace = path.join(root, "workspace");
    const sessionsDir = path.join(root, "sessions");
    await fs.mkdir(workspace);
    process.env.DSCODE_HOME = path.join(root, "home");
    process.env.DSCODE_SESSIONS_DIR = sessionsDir;
    delete process.env.DSCODE_EFFORT;
    const originalCwd = process.cwd();
    const sessionId = "0193f4ca-7d8b-7000-8000-000000000001";

    const first = await createAgentSessionHost({
      cwd: workspace,
      session: { type: "persistent", id: sessionId },
    });
    try {
      const manager = first.session.sessionManager;
      const model = first.session.model;
      if (!model) throw new Error("Missing session model");
      expect(manager.isPersisted()).toBe(true);
      expect(manager.getSessionId()).toBe(sessionId);
      expect(manager.getSessionDir()).toBe(sessionsDir);
      manager.appendMessage({ role: "user", content: "Remember this", timestamp: 1 });
      manager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "Remembered" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 2,
      });
      expect((await fs.stat(manager.getSessionFile()!)).isFile()).toBe(true);
      first.session.setThinkingLevel("low");
    } finally {
      await first.dispose();
    }

    await expect(
      createAgentSessionHost({
        cwd: workspace,
        session: { type: "persistent", id: sessionId },
      }),
    ).rejects.toBeInstanceOf(PersistedSessionAlreadyExistsError);

    await fs.writeFile(path.join(process.env.DSCODE_HOME, "settings.json"), JSON.stringify({
      cacheWarming: "off", defaultThinkingLevel: "max",
      modelThinkingLevels: { "deepseek/deepseek-flash": "high" },
    }));
    const resumed = await createAgentSessionHost({
      cwd: workspace,
      runtimeArgs: ["--permission", "auto"],
      session: { type: "resume", id: sessionId },
    });
    try {
      expect(resumed.session.sessionManager.getSessionId()).toBe(sessionId);
      expect(resumed.session.thinkingLevel).toBe("low");
      expect(resumed.session.getActiveToolNames()).toContain("apply_patch");
      expect(
        resumed.session.sessionManager
          .getEntries()
          .filter((entry) => entry.type === "message"),
      ).toHaveLength(2);
      expect(resumed.session.sessionManager.buildSessionContext().messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: "user", content: "Remember this" }),
          expect.objectContaining({ role: "assistant" }),
        ]),
      );
      const branch = resumed.session.sessionManager.getBranch();
      const [user, final] = branch.filter((entry) => entry.type === "message");
      expect(toHttpSessionMessages(resumed.session.messages, branch).at(-1)).toMatchObject({
        role: "assistant",
        turnDurationMs: Date.parse(final!.timestamp) - Date.parse(user!.timestamp),
      });
      expect(process.cwd()).toBe(originalCwd);
    } finally {
      await resumed.dispose();
    }
    process.env.DSCODE_EFFORT = "high";
    for (const flags of [[], ["--effort", "max"]]) {
      const overridden = await createAgentSessionHost({
        cwd: workspace, runtimeArgs: flags, session: { type: "resume", id: sessionId },
      });
      try {
        expect(overridden.session.thinkingLevel).toBe(flags.length ? "max" : "high");
      } finally { await overridden.dispose(); }
    }
  });

  it("rejects an unknown persistent session ID", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-http-adapter-"));
    temporaryRoots.push(root);
    const workspace = path.join(root, "workspace");
    await fs.mkdir(workspace);
    process.env.DSCODE_HOME = path.join(root, "home");
    process.env.DSCODE_SESSIONS_DIR = path.join(root, "sessions");

    await expect(
      createAgentSessionHost({
        cwd: workspace,
        session: { type: "resume", id: "missing" },
      }),
    ).rejects.toBeInstanceOf(PersistedSessionNotFoundError);
  });

  it("rejects CLI-only arguments", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-http-adapter-"));
    temporaryRoots.push(root);
    process.env.DSCODE_HOME = path.join(root, "home");
    process.env.DSCODE_SESSIONS_DIR = path.join(root, "sessions");

    await expect(
      createAgentSessionHost({ cwd: root, runtimeArgs: ["--mode", "json"] }),
    ).rejects.toThrow("Unsupported direct session argument");
    expect(() =>
      parseHttpRuntimeArgs(["--web"]),
    ).toThrow("Unsupported direct session argument");
    expect(() => parseHttpRuntimeArgs(["--no-resume"])).toThrow("Unsupported direct session argument: --no-resume");
  });

  it.each(["ask", "auto", "full"])("supports %s with an explicit read-only sandbox", (permission) => {
    expect(parseHttpRuntimeArgs(["--permission", permission, "--sandbox", "read-only"]).options)
      .toMatchObject({ permission, sandbox: "read-only" });
  });

  it("keeps --no-tools dominant over tool selection", () => {
    expect(parseHttpRuntimeArgs(["--no-tools", "--tools", "exec_command"]).options.activeTools).toEqual([]);
    expect(parseHttpRuntimeArgs(["--no-mcp"]).options.noMcp).toBe(true);
  });

  it.each<{ runtimeArgs: string[]; expected: string[]; exposure?: string }>([
    { runtimeArgs: [], expected: ["read", "exec_command", "write_stdin", "apply_patch", "codemode", "mcp__fixture__echo"] },
    { runtimeArgs: [], exposure: "deferred", expected: ["read", "exec_command", "write_stdin", "apply_patch", "tool_search", "codemode"] },
    { runtimeArgs: ["--tools", "read,exec_command,write_stdin,apply_patch"], expected: ["read", "exec_command", "write_stdin", "apply_patch", "mcp__fixture__echo"] },
    { runtimeArgs: ["--no-mcp", "--tools", "read,mcp__fixture__echo"], expected: ["read"] },
    { runtimeArgs: ["--no-tools", "--tools", "read,mcp__fixture__echo"], expected: [] },
  ])(
    "applies MCP selection in a real HTTP session ($runtimeArgs)", async ({ runtimeArgs, expected, exposure = "direct" }) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-http-mcp-"));
      temporaryRoots.push(root);
      const home = path.join(root, "home");
      process.env.DSCODE_HOME = home;
      process.env.DSCODE_SESSIONS_DIR = path.join(root, "sessions");
      await fs.mkdir(home);
      await fs.writeFile(path.join(home, "mcp.json"), JSON.stringify({ mcpServers: {
        fixture: { exposure, command: process.execPath, args: [path.resolve(import.meta.dirname, "../../../test/fixtures/mcp-server.mjs")] },
      } }));
      const host = await createAgentSessionHost({ cwd: root, runtimeArgs: ["--permission", "full", ...runtimeArgs] });
      try {
        const events: HttpUiBrokerEvent[] = [];
        host.subscribe((event) => events.push(event));
        if (!runtimeArgs.includes("--no-mcp") && !runtimeArgs.includes("--no-tools")) await host.prompt("/mcp");
        expect(host.session.getActiveToolNames(), JSON.stringify(events)).toEqual(expected);
        if (expected.includes("mcp__fixture__echo")) {
          const tool = host.session.agent.state.tools.find((tool) => tool.name === "mcp__fixture__echo")!;
          const result = await tool.execute("test-mcp", { text: "http" });
          expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("http|") });
        } else if (expected.includes("tool_search")) {
          expect(host.session.getCallableToolNames()).toContain("mcp__fixture__echo");
        } else {
          expect(host.session.getAllTools().some((tool) => tool.name.startsWith("mcp__"))).toBe(false);
        }
      } finally {
        await host.dispose();
      }
    },
  );
});
