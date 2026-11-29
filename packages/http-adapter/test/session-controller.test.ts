import { get, type IncomingMessage, type ServerResponse } from "node:http";
import type { Readable } from "node:stream";
import type { AgentSessionEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SessionController,
  type HttpActivityPhase,
  type HttpAdapterEvent,
  type HttpAdapterServerHost,
} from "../src/session-controller.ts";
import type {
  SessionPortTurnContext,
  SessionPortTurnEvent,
} from "../src/session-port.ts";
import type { AgentMessage } from "../src/session-messages.ts";
import {
  createHttpUiBroker,
  type HttpUiBroker,
  type HttpUiBrokerListener,
} from "../src/ui-broker.ts";

interface FakeHost extends HttpAdapterServerHost {
  calls: string[];
  abortCount: number;
  disposeCount: number;
  subscribeCount: number;
  unsubscribeCount: number;
  uiBroker: HttpUiBroker;
}

interface EventStream {
  next(): Promise<HttpAdapterEvent>;
  close(): void;
}

interface ControllerHarness {
  controller: SessionController;
  host: FakeHost;
  terminalEvents: SessionPortTurnEvent[];
  logErrors: Array<{ bindings: Record<string, unknown>; message: string }>;
}

const servers: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function deferred(): {
  promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
} {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function createFakeHost(options?: {
  output?: string;
  messages?: readonly AgentMessage[];
  branch?: SessionEntry[];
  prompt?: (message: string) => Promise<void>;
  waitForIdle?: () => Promise<void>;
  abort?: () => Promise<void>;
  dispose?: () => Promise<void>;
  broker?: HttpUiBroker;
}): FakeHost {
  const broker = options?.broker ?? createHttpUiBroker();
  const branch = options?.branch;
  const host: FakeHost = {
    calls: [],
    abortCount: 0,
    disposeCount: 0,
    subscribeCount: 0,
    unsubscribeCount: 0,
    uiBroker: broker,
    session: {
      messages: options?.messages ?? [],
      ...(branch ? { sessionManager: { getBranch: () => branch, getLeafId: () => branch.at(-1)?.id ?? null } } : {}),
    },
    async prompt(message) {
      host.calls.push(`prompt:${message}`);
      await options?.prompt?.(message);
      host.calls.push("output");
      return options?.output;
    },
    async waitForIdle() {
      host.calls.push("wait");
      await options?.waitForIdle?.();
    },
    async abort() {
      host.abortCount += 1;
      await options?.abort?.();
    },
    subscribe(listener: HttpUiBrokerListener) {
      host.subscribeCount += 1;
      const unsubscribe = broker.subscribe(listener);
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        host.unsubscribeCount += 1;
        unsubscribe();
      };
    },
    async dispose() {
      host.disposeCount += 1;
      try {
        await options?.dispose?.();
      } finally {
        broker.dispose();
      }
    },
  };
  return host;
}

function createHarness(
  options?: Parameters<typeof createFakeHost>[0],
): ControllerHarness {
  const host = createFakeHost(options);
  const terminalEvents: SessionPortTurnEvent[] = [];
  const logErrors: Array<{
    bindings: Record<string, unknown>;
    message: string;
  }> = [];
  const controller = new SessionController(
    "session-1",
    "main",
    host,
    {
      error(bindings, message) {
        logErrors.push({ bindings, message });
      },
    },
    (event) => terminalEvents.push(event),
  );
  return { controller, host, terminalEvents, logErrors };
}

function startTurn(
  controller: SessionController,
  message: string,
  clientId?: string,
  context?: SessionPortTurnContext,
): { id: string; status: "running" } {
  const turn = controller.startTurn(message, clientId, context);
  if (!turn) throw new Error("Expected the Turn to start");
  return turn;
}

async function openEventStream(
  controller: SessionController,
): Promise<EventStream> {
  const server = Fastify();
  server.get("/events", async (request, reply) =>
    controller.openEventStream(request, reply),
  );
  servers.push(server);

  const abortController = new AbortController();
  const response = await server.inject({
    method: "GET",
    url: "/events",
    payloadAsStream: true,
    signal: abortController.signal,
  });
  return readEventStream(response.stream(), abortController);
}

function readEventStream(stream: Readable, abortController: AbortController): EventStream {
  const events: HttpAdapterEvent[] = [];
  const waiters: Array<(event: HttpAdapterEvent) => void> = [];
  let buffer = "";

  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const boundary = buffer.indexOf("\n\n");
      if (boundary === -1) break;
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = frame
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice(6);
      if (!data) continue;
      const event = JSON.parse(data) as HttpAdapterEvent;
      const waiter = waiters.shift();
      if (waiter) waiter(event);
      else events.push(event);
    }
  });

  return {
    next() {
      const event = events.shift();
      if (event) return Promise.resolve(event);
      return new Promise<HttpAdapterEvent>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("Timed out waiting for SSE event")),
          2000,
        );
        waiters.push((value) => {
          clearTimeout(timeout);
          resolve(value);
        });
      });
    },
    close() {
      abortController.abort();
      stream.destroy();
    },
  };
}

async function openBackpressuredStream(controller: SessionController, blockWrites: number[]) {
  const server = Fastify();
  let response!: ServerResponse;
  const writes: string[] = [];
  // Fastify injection emits drain on reads even without backpressure; use a real socket.
  server.get("/events", async (request, reply) => {
    response = reply.raw;
    const write = response.write.bind(response);
    response.write = (chunk) => {
      writes.push(chunk);
      const ready = write(chunk);
      // Node has accepted the frame even when it asks us to wait for drain.
      return !blockWrites.includes(writes.length) && ready;
    };
    return controller.openEventStream(request, reply);
  });
  servers.push(server);
  const address = await server.listen({ host: "127.0.0.1", port: 0 });
  const abortController = new AbortController();
  const incoming = await new Promise<IncomingMessage>((resolve, reject) => {
    get(`${address}/events`, { signal: abortController.signal }, resolve).once("error", reject);
  });
  incoming.on("error", () => {}); // The budget test intentionally destroys this connection.
  return {
    stream: readEventStream(incoming, abortController), response, writes,
    drain: () => response.emit("drain"),
  };
}

async function waitForCall(host: FakeHost, call: string): Promise<void> {
  await vi.waitFor(() => expect(host.calls).toContain(call));
}

async function expectActivity(
  events: EventStream,
  turnId: string,
  phase: HttpActivityPhase,
): Promise<void> {
  expect(await events.next()).toEqual({ type: "activity", turnId, phase });
}

describe("SessionController", () => {
  it.each([
    { name: "scheduled", context: undefined, output: undefined },
    { name: "IM", context: { source: { type: "im" as const, conversationAlias: "conv-1" } }, output: "Model result" },
  ])("immediately rejects interactive UI requests for $name Turns and reports unfinished operations", async ({ context, output }) => {
    const broker = createHttpUiBroker();
    const results: unknown[] = [];
    const observedMethods: string[] = [];
    broker.subscribe((event) => {
      if (event.type === "ui_request") observedMethods.push(event.request.method);
    });
    const harness = createHarness({
      broker,
      ...(output !== undefined ? { output } : {}),
      prompt: async message => {
        if (message !== "Headless request") return;
        results.push(await broker.uiContext.confirm("Confirm", "Details"));
        results.push(await broker.uiContext.select("Select", ["one", "two"]));
        results.push(await broker.uiContext.input("Input"));
        results.push(await broker.uiContext.editor("Editor"));
      },
    });

    const turn = startTurn(harness.controller, "Headless request", undefined, context);

    await vi.waitFor(() => expect(harness.terminalEvents).toHaveLength(1));
    expect(results).toEqual([false, undefined, undefined, undefined]);
    expect(observedMethods).toEqual(["confirm", "select", "input", "editor"]);
    const completed = harness.terminalEvents[0]!;
    expect(completed.status).toBe("completed");
    if (completed.status !== "completed") throw new Error("Expected completed Turn");
    expect(completed.warnings).toHaveLength(1);
    const warning = completed.warnings![0]!;
    expect(warning).toContain("部分操作未执行");
    for (const title of ["Confirm", "Select", "Input", "Editor"]) expect(warning).toContain(`- ${title}`);
    expect(completed.output).toBe(output ? `${output}\n\n${warning}` : warning);
    expect(completed.context).toEqual(context);
    expect(harness.controller.descriptor.status).toBe("idle");

    const replay = await openEventStream(harness.controller);
    expect(await replay.next()).toMatchObject({ type: "turn", turnId: turn.id, output: completed.output, warnings: [warning] });
    replay.close();

    startTurn(harness.controller, "Next request");
    await vi.waitFor(() => expect(harness.terminalEvents).toHaveLength(2));
    expect(harness.terminalEvents[1]).toMatchObject({ status: "completed", output: output ?? null });
    expect(harness.terminalEvents[1]).not.toHaveProperty("warnings");
  });

  it("keeps browser approvals pending until the user responds, without headless warnings", async () => {
    const broker = createHttpUiBroker();
    let requestId: string | undefined;
    broker.subscribe(event => { if (event.type === "ui_request") requestId = event.request.id; });
    let approved: boolean | undefined;
    const harness = createHarness({ broker, output: "Done", prompt: async () => {
      approved = await broker.uiContext.confirm("Allow tool?", "Details");
    } });
    const turn = startTurn(harness.controller, "Browser request", "browser");
    await vi.waitFor(() => expect(requestId).toBeDefined());
    expect(approved).toBeUndefined();
    expect(harness.terminalEvents).toEqual([]);
    expect(harness.controller.descriptor.status).toBe("running");
    harness.controller.respond({ requestId: requestId!, confirmed: true });
    await vi.waitFor(() => expect(harness.terminalEvents).toHaveLength(1));
    expect(approved).toBe(true);
    expect(harness.terminalEvents).toEqual([{ status: "completed", turnId: turn.id, output: "Done" }]);
  });

  it("owns the descriptor, messages, and one-active-Turn guard", async () => {
    const promptBlocked = deferred();
    const messages: AgentMessage[] = [
      { role: "user", content: "Previous", timestamp: 1 },
    ];
    const harness = createHarness({
      messages,
      output: "Completed",
      prompt: async () => promptBlocked.promise,
    });

    expect(harness.controller.descriptor).toEqual({
      id: "session-1",
      workspaceId: "main",
      persisted: true,
      status: "idle",
    });
    expect(harness.controller.messages).toBe(messages);

    const turn = startTurn(harness.controller, "First");
    expect(harness.controller.descriptor.status).toBe("running");
    expect(harness.controller.startTurn("Overlap", undefined)).toBeUndefined();

    promptBlocked.resolve();
    await vi.waitFor(() => expect(harness.controller.descriptor.status).toBe("idle"));
    expect(harness.controller.descriptor.status).toBe("idle");
    expect(harness.terminalEvents).toEqual([
      { status: "completed", turnId: turn.id, output: "Completed" },
    ]);
  });

  it("streams Turn progress and replays only the latest Turn event", async () => {
    const promptBlocked = deferred();
    const harness = createHarness({ prompt: async () => promptBlocked.promise });
    const live = await openEventStream(harness.controller);

    const turn = startTurn(harness.controller, "/status", "browser");
    expect(await live.next()).toEqual({
      type: "turn",
      turnId: turn.id,
      status: "running",
      message: "/status",
      clientId: "browser",
    });

    promptBlocked.resolve();
    expect(await live.next()).toEqual({
      type: "turn",
      turnId: turn.id,
      status: "completed",
      output: null,
    });
    const replay = await openEventStream(harness.controller);
    expect(await replay.next()).toEqual({
      type: "turn",
      turnId: turn.id,
      status: "completed",
      output: null,
    });
    live.close();
    replay.close();
  });

  it("pauses only the backpressured stream and resumes queued events in order across drains", async () => {
    const promptBlocked = deferred();
    const { controller, host } = createHarness({ prompt: async () => promptBlocked.promise });
    const running = startTurn(controller, "Keep streaming", "browser");
    const slow = await openBackpressuredStream(controller, [1, 2]);
    const healthy = await openEventStream(controller);
    try {
      for (const stream of [slow.stream, healthy]) {
        expect(await stream.next()).toMatchObject({ type: "turn", status: "running", turnId: running.id });
      }
      await expectActivity(healthy, running.id, "processing");
      host.uiBroker.uiContext.notify("first");
      host.uiBroker.uiContext.notify("second");
      expect(slow.response.writableEnded).toBe(false);
      expect(slow.writes).toHaveLength(1);
      expect(await healthy.next()).toMatchObject({ event: { method: "notify", message: "first" } });
      expect(await healthy.next()).toMatchObject({ event: { method: "notify", message: "second" } });

      slow.drain();
      expect(slow.writes).toHaveLength(2);
      await expectActivity(slow.stream, running.id, "processing");
      host.uiBroker.uiContext.notify("third");
      expect(slow.writes).toHaveLength(2);

      slow.drain();
      for (const message of ["first", "second", "third"]) {
        expect(await slow.stream.next()).toMatchObject({ event: { method: "notify", message } });
      }
    } finally {
      promptBlocked.resolve();
      slow.stream.close();
      healthy.close();
    }
  });

  it.each([
    // These two frames exceed 1 MiB in UTF-8 but use only 400,000 code units.
    { limit: "UTF-8 byte", message: "字".repeat(200_000), overflowAt: 2 },
    { limit: "frame count", message: "Queued", overflowAt: 513 },
  ])("disconnects only the backpressured stream when it exceeds its $limit budget", async ({ message, overflowAt }) => {
    const promptBlocked = deferred();
    const { controller, host } = createHarness({ prompt: async () => promptBlocked.promise });
    const slow = await openBackpressuredStream(controller, [1]);
    const healthy = await openEventStream(controller);
    try {
      const running = startTurn(controller, "Keep streaming", "browser");
      expect(await healthy.next()).toMatchObject({ type: "turn", status: "running", turnId: running.id });
      for (let frame = 1; frame < overflowAt; frame++) host.uiBroker.uiContext.notify(message);
      expect(slow.response.destroyed).toBe(false);
      host.uiBroker.uiContext.notify(message);
      expect(slow.response.destroyed).toBe(true);
      expect(slow.writes).toHaveLength(1);
      expect(host.unsubscribeCount).toBe(1);

      host.uiBroker.uiContext.notify("healthy still connected");
      for (let frame = 0; frame < overflowAt; frame++) {
        expect(await healthy.next()).toMatchObject({ event: { method: "notify", message } });
      }
      expect(await healthy.next()).toMatchObject({ event: { method: "notify", message: "healthy still connected" } });
    } finally {
      promptBlocked.resolve();
      slow.stream.close();
      healthy.close();
    }
  });

  it("reports the same entry-based duration in completion and history without reusing it for a command", async () => {
    const branch: SessionEntry[] = [];
    const messages: AgentMessage[] = [];
    const append = (message: Extract<AgentMessage, { role: "user" | "assistant" }>, entryMs: number) => {
      branch.push({ type: "message", id: `entry-${branch.length}`, parentId: branch.at(-1)?.id ?? null,
        message, timestamp: new Date(entryMs).toISOString() });
      messages.push(message);
    };
    const harness = createHarness({
      branch, messages, output: "Done",
      prompt: async (message) => {
        if (message !== "Question") return;
        append({ role: "user", content: message, timestamp: 0 }, 1_000);
        append({ role: "assistant", content: [{ type: "text", text: "Done" }],
          api: "openai-responses", provider: "fixture", model: "fixture", stopReason: "stop", timestamp: 2_000,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        }, 482_999);
      },
    });
    const live = await openEventStream(harness.controller);
    try {
      const turn = startTurn(harness.controller, "Question", "browser");
      expect(await live.next()).toMatchObject({ turnId: turn.id, status: "running" });
      expect(await live.next()).toMatchObject({ turnId: turn.id, status: "completed", durationMs: 481_999 });
      expect(harness.controller.history.at(-1)).toMatchObject({ role: "assistant", timestamp: 2_000, turnDurationMs: 481_999 });

      const command = startTurn(harness.controller, "/status", "browser");
      expect(await live.next()).toMatchObject({ turnId: command.id, status: "running" });
      const result = await live.next();
      expect(result).toMatchObject({ turnId: command.id, status: "completed" });
      expect(result).not.toHaveProperty("durationMs");
    } finally {
      live.close();
    }
  });

  it("keeps internal IM source context on Port terminal events but out of SSE", async () => {
    const promptBlocked = deferred();
    const harness = createHarness({ prompt: async () => promptBlocked.promise });
    const live = await openEventStream(harness.controller);
    const context: SessionPortTurnContext = {
      source: { type: "im", conversationAlias: "conv-example" },
    };

    const turn = startTurn(harness.controller, "来自 IM", undefined, context);
    expect(await live.next()).toEqual({
      type: "turn",
      turnId: turn.id,
      status: "running",
      message: "来自 IM",
    });

    promptBlocked.resolve();
    expect(await live.next()).toEqual({
      type: "turn",
      turnId: turn.id,
      status: "completed",
      output: null,
    });
    await vi.waitFor(() =>
      expect(harness.terminalEvents).toEqual([
        {
          status: "completed",
          turnId: turn.id,
          output: null,
          context,
        },
      ]),
    );
    live.close();
  });

  it("publishes output for consecutive Turns with identical assistant text", async () => {
    const harness = createHarness({ output: "Same answer" });

    const first = startTurn(harness.controller, "First");
    await vi.waitFor(() => expect(harness.controller.descriptor.status).toBe("idle"));
    const second = startTurn(harness.controller, "Second");
    await vi.waitFor(() => expect(harness.controller.descriptor.status).toBe("idle"));

    expect(harness.terminalEvents).toEqual([
      { status: "completed", turnId: first.id, output: "Same answer" },
      { status: "completed", turnId: second.id, output: "Same answer" },
    ]);
  });

  it("publishes failure and releases the Turn guard", async () => {
    let attempts = 0;
    const harness = createHarness({
      output: "Recovered",
      prompt: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("provider failed");
      },
    });
    const events = await openEventStream(harness.controller);

    const failed = startTurn(harness.controller, "First");
    expect(await events.next()).toMatchObject({
      type: "turn",
      turnId: failed.id,
      status: "running",
    });
    await vi.waitFor(() => expect(harness.controller.descriptor.status).toBe("idle"));
    expect(await events.next()).toEqual({
      type: "turn",
      turnId: failed.id,
      status: "failed",
      error: "provider failed",
    });
    expect(harness.terminalEvents[0]).toEqual({
      status: "failed",
      turnId: failed.id,
    });
    expect(harness.logErrors[0]).toMatchObject({
      message: "Agent turn failed",
      bindings: { turnId: failed.id },
    });

    const recovered = startTurn(harness.controller, "Second");
    await vi.waitFor(() => expect(harness.controller.descriptor.status).toBe("idle"));
    expect(harness.terminalEvents[1]).toEqual({
      status: "completed",
      turnId: recovered.id,
      output: "Recovered",
    });
    events.close();
  });

  it("uses processing for subsequent model turns", async () => {
    const promptBlocked = deferred();
    const broker = createHttpUiBroker();
    const harness = createHarness({
      broker,
      prompt: async () => promptBlocked.promise,
    });
    const events = await openEventStream(harness.controller);
    const turn = startTurn(harness.controller, "Continue this", "browser");

    expect(await events.next()).toMatchObject({
      type: "turn",
      turnId: turn.id,
      status: "running",
    });

    broker.publishSessionEvent({ type: "turn_start" } as AgentSessionEvent);
    await expectActivity(events, turn.id, "reading");

    broker.publishSessionEvent({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "First round" },
    } as AgentSessionEvent);
    await expectActivity(events, turn.id, "output");
    expect(await events.next()).toMatchObject({
      type: "assistant_text_delta",
      delta: "First round",
    });

    broker.publishSessionEvent({ type: "turn_end" } as AgentSessionEvent);
    broker.publishSessionEvent({ type: "turn_start" } as AgentSessionEvent);
    await expectActivity(events, turn.id, "processing");

    events.close();
    promptBlocked.resolve();
    await vi.waitFor(() => expect(harness.controller.descriptor.status).toBe("idle"));
  });

  it("derives and replays the current activity phase", async () => {
    const promptBlocked = deferred();
    const broker = createHttpUiBroker();
    const harness = createHarness({
      broker,
      prompt: async () => promptBlocked.promise,
    });
    const events = await openEventStream(harness.controller);
    const turn = startTurn(harness.controller, "Explain this", "browser");

    expect(await events.next()).toMatchObject({
      type: "turn",
      turnId: turn.id,
      status: "running",
    });

    broker.publishSessionEvent({ type: "turn_start" } as AgentSessionEvent);
    await expectActivity(events, turn.id, "reading");

    broker.publishSessionEvent({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
    } as AgentSessionEvent);
    await expectActivity(events, turn.id, "thinking");
    expect(await events.next()).toMatchObject({ type: "thinking_start" });

    broker.publishSessionEvent({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "Hello" },
    } as AgentSessionEvent);
    await expectActivity(events, turn.id, "output");
    expect(await events.next()).toMatchObject({
      type: "assistant_text_delta",
      delta: "Hello",
    });

    broker.publishSessionEvent({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_start", contentIndex: 1 },
    } as AgentSessionEvent);
    expect(await events.next()).toMatchObject({ type: "thinking_start" });

    broker.publishSessionEvent({
      type: "tool_execution_start",
      toolCallId: "tool-1",
      parentToolCallId: "code-parent",
      toolName: "read",
      args: { path: "README.md" },
    } as AgentSessionEvent);
    await expectActivity(events, turn.id, "executing");
    expect(await events.next()).toMatchObject({
      type: "tool",
      phase: "started",
      toolCallId: "tool-1",
      parentToolCallId: "code-parent",
    });

    broker.publishSessionEvent({
      type: "tool_execution_end",
      toolCallId: "tool-1",
      parentToolCallId: "code-parent",
      toolName: "read",
      result: { content: [] },
      isError: false,
    } as AgentSessionEvent);
    expect(await events.next()).toMatchObject({
      type: "tool",
      phase: "completed",
      toolCallId: "tool-1",
      parentToolCallId: "code-parent",
    });

    broker.publishSessionEvent({ type: "turn_end" } as AgentSessionEvent);
    await expectActivity(events, turn.id, "processing");

    broker.publishSessionEvent({ type: "turn_start" } as AgentSessionEvent);
    broker.publishSessionEvent({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_start", contentIndex: 2 },
    } as AgentSessionEvent);
    await expectActivity(events, turn.id, "thinking");
    expect(await events.next()).toMatchObject({ type: "thinking_start" });

    broker.publishSessionEvent({
      type: "compaction_start",
      reason: "threshold",
    } as AgentSessionEvent);
    await expectActivity(events, turn.id, "compaction");
    expect(await events.next()).toMatchObject({ type: "compaction_start" });

    broker.publishSessionEvent({
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      willRetry: false,
    } as AgentSessionEvent);
    await expectActivity(events, turn.id, "processing");
    expect(await events.next()).toMatchObject({ type: "compaction_end" });

    broker.publishSessionEvent({
      type: "agent_end",
      messages: [],
      willRetry: true,
    } as AgentSessionEvent);

    const replay = await openEventStream(harness.controller);
    expect(await replay.next()).toMatchObject({
      type: "turn",
      turnId: turn.id,
      status: "running",
    });
    await expectActivity(replay, turn.id, "processing");

    events.close();
    replay.close();
    promptBlocked.resolve();
    await vi.waitFor(() => expect(harness.controller.descriptor.status).toBe("idle"));
  });

  it("shares repeated abort attempts and publishes aborted", async () => {
    const promptBlocked = deferred();
    const abortBlocked = deferred();
    const harness = createHarness({
      prompt: async () => promptBlocked.promise,
      abort: async () => abortBlocked.promise,
    });
    const turn = startTurn(harness.controller, "Long task");

    expect(await harness.controller.abortTurn("missing")).toBe("not_found");
    const firstAbort = harness.controller.abortTurn(turn.id);
    await vi.waitFor(() => expect(harness.host.abortCount).toBe(1));
    const repeatedAbort = harness.controller.abortTurn(turn.id);
    expect(harness.controller.descriptor.status).toBe("aborting");

    abortBlocked.resolve();
    await expect(Promise.all([firstAbort, repeatedAbort])).resolves.toEqual([
      "aborting",
      "aborting",
    ]);
    promptBlocked.resolve();
    await vi.waitFor(() => expect(harness.controller.descriptor.status).toBe("idle"));
    expect(harness.terminalEvents).toEqual([
      { status: "aborted", turnId: turn.id },
    ]);
  });

  it("completes normally when an abort attempt fails after settlement", async () => {
    const promptBlocked = deferred();
    const abortBlocked = deferred();
    const harness = createHarness({
      output: "Finished",
      prompt: async () => promptBlocked.promise,
      abort: async () => abortBlocked.promise,
    });
    const turn = startTurn(harness.controller, "Long task");

    const abortAttempt = harness.controller.abortTurn(turn.id);
    await vi.waitFor(() => expect(harness.host.abortCount).toBe(1));
    promptBlocked.resolve();
    await waitForCall(harness.host, "wait");
    abortBlocked.reject(new Error("abort failed"));

    await expect(abortAttempt).resolves.toBe("failed");
    await vi.waitFor(() => expect(harness.controller.descriptor.status).toBe("idle"));
    expect(harness.terminalEvents).toEqual([
      { status: "completed", turnId: turn.id, output: "Finished" },
    ]);
  });

  it("translates broker events and forwards UI responses", async () => {
    const broker = createHttpUiBroker();
    const harness = createHarness({ broker });
    const events = await openEventStream(harness.controller);

    broker.publishSessionEvent({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "Hello" },
    } as AgentSessionEvent);
    broker.publishSessionEvent({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
    } as AgentSessionEvent);
    broker.publishSessionEvent({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "internal" },
    } as AgentSessionEvent);
    broker.publishSessionEvent({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_end", content: "internal" },
    } as AgentSessionEvent);
    broker.publishSessionEvent({
      type: "compaction_start",
      reason: "threshold",
    } as AgentSessionEvent);
    broker.publishSessionEvent({
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      willRetry: false,
    } as AgentSessionEvent);
    broker.publishSessionEvent({
      type: "tool_execution_start",
      toolCallId: "tool-1",
      toolName: "read",
      args: { path: "README.md" },
    } as AgentSessionEvent);
    broker.publishSessionEvent({
      type: "entry_appended",
      entry: {
        type: "custom",
        customType: "dscode-diff",
        data: { checkpointId: "checkpoint-1", patch: "*** Begin Patch\n+line\n*** End Patch" },
        id: "entry-1",
        parentId: null,
        timestamp: "2026-09-07T00:00:00.000Z",
      },
    } as AgentSessionEvent);
    broker.publishExtensionError({
      extensionPath: "extension.ts",
      event: "tool_call",
      error: "Extension failed",
      stack: "hidden",
    });

    expect(await events.next()).toMatchObject({
      type: "assistant_text_delta",
      delta: "Hello",
    });
    expect(await events.next()).toMatchObject({ type: "thinking_start" });
    expect(await events.next()).toMatchObject({ type: "thinking_end" });
    expect(await events.next()).toMatchObject({ type: "compaction_start" });
    expect(await events.next()).toMatchObject({ type: "compaction_end" });
    expect(await events.next()).toMatchObject({
      type: "tool",
      phase: "started",
      toolCallId: "tool-1",
    });
    expect(await events.next()).toEqual({
      type: "checkpoint_diff",
      turnId: null,
      checkpointId: "checkpoint-1",
      patch: "*** Begin Patch\n+line\n*** End Patch",
    });
    expect(await events.next()).toEqual({
      type: "extension_error",
      turnId: null,
      error: {
        extensionPath: "extension.ts",
        event: "tool_call",
        message: "Extension failed",
      },
    });

    let requestId = "";
    broker.subscribe((event) => {
      if (event.type === "ui_request") requestId = event.request.id;
    });
    const confirmation = broker.uiContext.confirm("Continue?", "Details");
    await vi.waitFor(() => expect(requestId).not.toBe(""));
    harness.controller.respond({ requestId, confirmed: true });
    await expect(confirmation).resolves.toBe(true);
    events.close();
  });

  it("closes streams and shares a successful disposal attempt", async () => {
    const disposeBlocked = deferred();
    const harness = createHarness({ dispose: async () => disposeBlocked.promise });
    const events = await openEventStream(harness.controller);

    const first = harness.controller.dispose();
    const repeated = harness.controller.dispose();
    expect(repeated).toBe(first);
    expect(harness.host.abortCount).toBe(1);
    expect(harness.host.unsubscribeCount).toBe(2);

    disposeBlocked.resolve();
    await expect(Promise.all([first, repeated])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(harness.host.disposeCount).toBe(1);
    events.close();
  });
});
