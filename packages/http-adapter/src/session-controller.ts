import { randomUUID } from "node:crypto";
import type { DSCodeSessionRuntime, SessionHandoff } from "@aclisp/dsagent-core";
import { findCompletedExecutions } from "@aclisp/dsagent-core/session-runtime";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ServerResponse } from "node:http";
import type { FastifyReply, FastifyRequest } from "fastify";
import type {
  SessionPortTurnContext,
  SessionPortTurnEvent,
} from "./session-port.ts";
import { toHttpSessionMessages, type AgentMessage, type HttpSessionMessage } from "./session-messages.ts";
import { SessionHistory, type HistoryQuery } from "./session-history.ts";
import type {
  HttpUiBroker,
  HttpUiBrokerEvent,
  HttpUiBrokerListener,
  HttpUiEvent,
  HttpUiRequest,
  HttpUiResponse,
} from "./ui-broker.ts";

export interface HttpAdapterServerHost {
  readonly session: {
    readonly messages: readonly AgentMessage[];
    readonly sessionName?: string | undefined;
    readonly sessionManager?: Pick<SessionManager, "getBranch" | "getLeafId">;
  };
  readonly uiBroker: Pick<HttpUiBroker, "respond">;
  readonly handoff?: Pick<DSCodeSessionRuntime, "assertIdle" | "getPosition">;
  prompt(message: string): Promise<string | undefined>;
  abort(): Promise<void>;
  waitForIdle(): Promise<void>;
  subscribe(listener: HttpUiBrokerListener): () => void;
  dispose(): Promise<void>;
}

export type HttpSessionStatus = "idle" | "running" | "aborting";

export interface HttpSessionDescriptor {
  id: string;
  workspaceId: string;
  persisted: true;
  status: HttpSessionStatus;
}

export type HttpTurnStatus =
  | "running"
  | "aborting"
  | "completed"
  | "failed"
  | "aborted";

export type HttpActivityPhase =
  | "processing"
  | "reading"
  | "thinking"
  | "output"
  | "executing"
  | "compaction";

export type HttpAdapterEvent =
  | { type: "history"; version: string }
  | {
      type: "turn";
      turnId: string;
      status: HttpTurnStatus;
      output?: string | null;
      durationMs?: number;
      warnings?: readonly string[];
      error?: string;
      message?: string;
      clientId?: string;
      history?: { previous: string | null; after: string; version: string };
    }
  | { type: "activity"; turnId: string; phase: HttpActivityPhase }
  | { type: "assistant_text_delta"; turnId: string | null; delta: string }
  | { type: "thinking_start"; turnId: string | null }
  | { type: "thinking_end"; turnId: string | null }
  | { type: "compaction_start"; turnId: string | null }
  | { type: "compaction_end"; turnId: string | null }
  | {
      type: "tool";
      turnId: string | null;
      phase: "started";
      toolCallId: string;
      parentToolCallId?: string;
      name: string;
      args: unknown;
    }
  | {
      type: "tool";
      turnId: string | null;
      phase: "updated";
      toolCallId: string;
      parentToolCallId?: string;
      name: string;
      args: unknown;
      partialResult: unknown;
    }
  | {
      type: "tool";
      turnId: string | null;
      phase: "completed";
      toolCallId: string;
      parentToolCallId?: string;
      name: string;
      result: unknown;
      isError: boolean;
    }
  | { type: "ui_request"; turnId: string | null; request: HttpUiRequest }
  | { type: "ui_event"; turnId: string | null; event: HttpUiEvent }
  | {
      type: "checkpoint_diff";
      turnId: string | null;
      checkpointId: string;
      patch: string;
    }
  | {
      type: "extension_error";
      turnId: string | null;
      error: { extensionPath: string; event: string; message: string };
    };

export interface SessionControllerLogger {
  error(bindings: Record<string, unknown>, message: string): void;
}

interface AbortAttempt {
  ok: boolean;
  error?: unknown;
}

interface ActiveTurn {
  id: string;
  historyStart: string;
  clientId?: string;
  context?: SessionPortTurnContext;
  abortAttempt?: Promise<AbortAttempt>;
  rejectedUiRequests?: Set<string>;
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const KEEPALIVE_INTERVAL_MS = 30_000;
const MAX_PENDING_SSE_BYTES = 1024 * 1024;
const MAX_PENDING_SSE_FRAMES = 512;

interface EventStreamState {
  history: boolean;
  blocked: boolean;
  pending: Array<{ frame: string; bytes: number }>;
  pendingBytes: number;
  cleanup(): void;
}

export class SessionController {
  private readonly transcript = new SessionHistory();
  private readonly eventStreams = new Map<ServerResponse, EventStreamState>();
  private activeTurn: ActiveTurn | undefined;
  private latestTurnEvent:
    | Extract<HttpAdapterEvent, { type: "turn" }>
    | undefined;
  private latestActivityEvent:
    | Extract<HttpAdapterEvent, { type: "activity" }>
    | undefined;
  private assistantTextSeen = false;
  private hasStartedModelTurn = false;
  private disposePromise: Promise<void> | undefined;
  private readonly unsubscribeBrokerEvents: () => void;
  readonly id: string;
  readonly workspaceId: string;
  private readonly host: HttpAdapterServerHost;
  private readonly log: SessionControllerLogger;
  private readonly publishTerminalTurn: (event: SessionPortTurnEvent) => void;

  constructor(
    id: string,
    workspaceId: string,
    host: HttpAdapterServerHost,
    log: SessionControllerLogger,
    publishTerminalTurn: (event: SessionPortTurnEvent) => void,
  ) {
    this.id = id;
    this.workspaceId = workspaceId;
    this.host = host;
    this.log = log;
    this.publishTerminalTurn = publishTerminalTurn;
    this.unsubscribeBrokerEvents = host.subscribe((event) => {
      this.handleActivityEvent(event);
      if (
        event.type !== "ui_request" ||
        this.activeTurn === undefined ||
        this.activeTurn.clientId !== undefined
      ) {
        return;
      }
      (this.activeTurn.rejectedUiRequests ??= new Set()).add(event.request.title);
      try {
        host.uiBroker.respond(
          event.request.method === "confirm"
            ? { requestId: event.request.id, confirmed: false }
            : { requestId: event.request.id, cancelled: true },
        );
      } catch (error) {
        this.log.error(
          { err: error, turnId: this.activeTurn.id },
          "Headless UI request fallback failed",
        );
      }
    });
  }

  get descriptor(): HttpSessionDescriptor {
    return {
      id: this.id,
      workspaceId: this.workspaceId,
      persisted: true,
      status: this.activeTurn
        ? this.activeTurn.abortAttempt
          ? "aborting"
          : "running"
        : "idle",
    };
  }

  get messages(): readonly AgentMessage[] {
    return this.host.session.messages;
  }

  get history(): HttpSessionMessage[] {
    return toHttpSessionMessages(this.messages, this.host.session.sessionManager?.getBranch());
  }

  private get historyVersion(): string {
    const turn = this.latestTurnEvent;
    // Do not chase a constantly moving tool stream during the handshake.
    // The client reconciles a turn joined in progress when it finishes.
    const start = this.activeTurn?.historyStart;
    const live = turn?.status === "running" || turn?.status === "aborting";
    const edge = live && start && this.transcript.follows(start) ? start : this.transcript.end;
    return `${edge}:${turn?.turnId ?? ""}:${turn?.status ?? ""}`;
  }

  historyPage(query: HistoryQuery) {
    const { messages, page } = this.transcript.update(this.messages).page(
      query, () => this.host.session.sessionManager?.getBranch() ?? [], this.activeTurn?.historyStart,
    );
    // Failed and aborted turns have no persisted status message. Preserve
    // the outcome without replaying the terminal event's output over SSE.
    const latest = this.latestTurnEvent;
    const terminal = !page.hasLater && !this.activeTurn && latest
      ? { turnId: latest.turnId, status: latest.status } : null;
    return { messages, page: { ...page, version: this.historyVersion, active: !!this.activeTurn, terminal } };
  }

  prepareTakeback(): SessionHandoff {
    if (this.activeTurn) throw new Error("Finish the Web turn or approval before running /tui.");
    if (!this.host.handoff) throw new Error("This host does not support session handoff.");
    this.host.handoff.assertIdle();
    return this.getHandoff();
  }

  getHandoff(): SessionHandoff {
    if (!this.host.handoff) throw new Error("This host does not support session handoff.");
    const position = this.host.handoff.getPosition();
    if (position) return { position };
    const sessionName = this.host.session.sessionName;
    return { position: null, ...(sessionName ? { sessionName } : {}) };
  }

  private closeEventStream(response: ServerResponse): void {
    const stream = this.eventStreams.get(response);
    if (!stream) return;
    this.eventStreams.delete(response);
    stream.pending.length = 0;
    stream.cleanup();
  }

  private destroyEventStream(response: ServerResponse): void {
    this.closeEventStream(response);
    response.destroy();
  }

  private writeEvent(response: ServerResponse, event: HttpAdapterEvent): void {
    if (!this.eventStreams.has(response)) return;
    try {
      this.writeEventFrame(response, `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    } catch {
      this.destroyEventStream(response);
    }
  }

  private writeEventFrame(response: ServerResponse, frame: string): void {
    const stream = this.eventStreams.get(response);
    if (!stream) return;
    if (response.destroyed || response.writableEnded) {
      this.closeEventStream(response);
      return;
    }
    if (stream.blocked) {
      const bytes = Buffer.byteLength(frame);
      if (stream.pending.length >= MAX_PENDING_SSE_FRAMES || stream.pendingBytes + bytes > MAX_PENDING_SSE_BYTES) {
        this.destroyEventStream(response);
        return;
      }
      stream.pending.push({ frame, bytes });
      stream.pendingBytes += bytes;
      return;
    }
    try {
      // false means Node accepted this frame but needs to drain before the next one.
      stream.blocked = !response.write(frame);
    } catch {
      this.destroyEventStream(response);
    }
  }

  private drainEventStream(response: ServerResponse): void {
    const stream = this.eventStreams.get(response);
    if (!stream) return;
    stream.blocked = false;
    while (!stream.blocked) {
      const next = stream.pending.shift();
      if (!next) return;
      stream.pendingBytes -= next.bytes;
      this.writeEventFrame(response, next.frame);
    }
  }

  private publish(event: HttpAdapterEvent): void {
    for (const response of this.eventStreams.keys()) {
      this.writeEvent(response, event);
    }
  }

  private setActivity(phase: HttpActivityPhase, publish = true): void {
    const turnId = this.activeTurn?.id;
    if (turnId === undefined) return;
    if (
      this.latestActivityEvent?.turnId === turnId &&
      this.latestActivityEvent.phase === phase
    ) {
      return;
    }

    const event: Extract<HttpAdapterEvent, { type: "activity" }> = {
      type: "activity",
      turnId,
      phase,
    };
    this.latestActivityEvent = event;
    if (publish) this.publish(event);
  }

  private handleActivityEvent(brokerEvent: HttpUiBrokerEvent): void {
    if (
      brokerEvent.type !== "session" ||
      this.activeTurn === undefined ||
      (this.latestTurnEvent?.status !== "running" &&
        this.latestTurnEvent?.status !== "aborting")
    ) {
      return;
    }

    const event = brokerEvent.event;
    if (event.type === "turn_start") {
      this.assistantTextSeen = false;
      const phase = this.hasStartedModelTurn ? "processing" : "reading";
      this.hasStartedModelTurn = true;
      this.setActivity(phase);
      return;
    }
    if (event.type === "message_update") {
      const messageEvent = event.assistantMessageEvent;
      if (messageEvent.type === "text_delta" && messageEvent.delta.length > 0) {
        this.assistantTextSeen = true;
        this.setActivity("output");
      } else if (
        messageEvent.type === "thinking_start" &&
        !this.assistantTextSeen
      ) {
        this.setActivity("thinking");
      }
      return;
    }
    if (event.type === "tool_execution_start") {
      this.setActivity("executing");
      return;
    }
    if (
      event.type === "turn_end" &&
      this.latestActivityEvent?.phase === "executing"
    ) {
      this.setActivity("processing");
      return;
    }
    if (event.type === "compaction_start") {
      this.setActivity("compaction");
      return;
    }
    if (event.type === "compaction_end") {
      this.setActivity("processing");
      return;
    }
    if (event.type === "agent_end" && event.willRetry) {
      this.setActivity("processing");
    }
  }

  private publishTurn(
    turnId: string,
    status: HttpTurnStatus,
    extras: {
      output?: string | null;
      durationMs?: number;
      warnings?: readonly string[];
      error?: string;
      message?: string;
      clientId?: string;
    } = {},
  ): void {
    const event: Extract<HttpAdapterEvent, { type: "turn" }> = {
      type: "turn",
      turnId,
      status,
      ...(extras.output !== undefined ? { output: extras.output } : {}),
      ...(extras.durationMs !== undefined ? { durationMs: extras.durationMs } : {}),
      ...(extras.warnings !== undefined ? { warnings: extras.warnings } : {}),
      ...(extras.error !== undefined ? { error: extras.error } : {}),
      ...(extras.message !== undefined ? { message: extras.message } : {}),
      ...(extras.clientId !== undefined ? { clientId: extras.clientId } : {}),
    };
    this.latestTurnEvent = event;
    if (status === "running" || status === "aborting") {
      this.publish(event);
    } else {
      const after = this.transcript.update(this.messages).end;
      const start = this.activeTurn?.historyStart;
      const previous = start && this.transcript.follows(start) ? start : null;
      const history = { previous, after, version: this.historyVersion };
      const withHistory = { ...event, history };
      for (const [response, stream] of this.eventStreams) {
        this.writeEvent(response, stream.history ? withHistory : event);
      }
    }
    if (status === "completed") {
      this.publishTerminalTurn({
        status,
        turnId,
        output: extras.output ?? null,
        ...(extras.warnings !== undefined ? { warnings: extras.warnings } : {}),
        ...(this.activeTurn?.context !== undefined
          ? { context: this.activeTurn.context }
          : {}),
      });
    } else if (status === "failed" || status === "aborted") {
      this.publishTerminalTurn({
        status,
        turnId,
        ...(this.activeTurn?.context !== undefined
          ? { context: this.activeTurn.context }
          : {}),
      });
    }
    if (status === "completed" || status === "failed" || status === "aborted") {
      this.latestActivityEvent = undefined;
      this.assistantTextSeen = false;
      this.hasStartedModelTurn = false;
    }
  }

  private translateBrokerEvent(
    brokerEvent: HttpUiBrokerEvent,
  ): HttpAdapterEvent | undefined {
    const turnId = this.activeTurn?.id ?? null;
    if (brokerEvent.type === "ui_request") {
      return { type: "ui_request", turnId, request: brokerEvent.request };
    }
    if (brokerEvent.type === "ui_event") {
      return { type: "ui_event", turnId, event: brokerEvent.event };
    }
    if (brokerEvent.type === "extension_error") {
      return {
        type: "extension_error",
        turnId,
        error: {
          extensionPath: brokerEvent.error.extensionPath,
          event: brokerEvent.error.event,
          message: brokerEvent.error.error,
        },
      };
    }

    const event = brokerEvent.event;
    if (event.type === "message_update") {
      const messageEvent = event.assistantMessageEvent;
      if (messageEvent.type === "text_delta") {
        return {
          type: "assistant_text_delta",
          turnId,
          delta: messageEvent.delta,
        };
      }
      if (messageEvent.type === "thinking_start") {
        return { type: "thinking_start", turnId };
      }
      if (messageEvent.type === "thinking_end") {
        return { type: "thinking_end", turnId };
      }
      return undefined;
    }
    if (event.type === "compaction_start") {
      return { type: "compaction_start", turnId };
    }
    if (event.type === "compaction_end") {
      return { type: "compaction_end", turnId };
    }
    if (event.type === "tool_execution_start") {
      return {
        type: "tool",
        turnId,
        phase: "started",
        toolCallId: event.toolCallId,
        ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
        name: event.toolName,
        args: event.args,
      };
    }
    if (event.type === "tool_execution_update") {
      return {
        type: "tool",
        turnId,
        phase: "updated",
        toolCallId: event.toolCallId,
        ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
        name: event.toolName,
        args: event.args,
        partialResult: event.partialResult,
      };
    }
    if (event.type === "tool_execution_end") {
      return {
        type: "tool",
        turnId,
        phase: "completed",
        toolCallId: event.toolCallId,
        ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
        name: event.toolName,
        result: event.result,
        isError: event.isError,
      };
    }
    if (
      event.type === "entry_appended" &&
      event.entry.type === "custom" &&
      event.entry.customType === "dscode-diff" &&
      isCheckpointDiff(event.entry.data)
    ) {
      return {
        type: "checkpoint_diff",
        turnId,
        checkpointId: event.entry.data.checkpointId,
        patch: event.entry.data.patch,
      };
    }
    return undefined;
  }

  openEventStream(request: FastifyRequest, reply: FastifyReply, history = false): FastifyReply {
    reply.hijack();
    const response = reply.raw;
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) response.setHeader(name, value);
    }
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    response.flushHeaders();

    const onDrain = () => this.drainEventStream(response);
    let unsubscribe: (() => void) | undefined;
    const keepalive = setInterval(() => {
      this.writeEventFrame(response, "event: ping\ndata: {}\n\n");
    }, KEEPALIVE_INTERVAL_MS);
    this.eventStreams.set(response, {
      history,
      blocked: false,
      pending: [],
      pendingBytes: 0,
      cleanup() {
        clearInterval(keepalive);
        response.off("drain", onDrain);
        unsubscribe?.();
      },
    });
    response.on("drain", onDrain);
    response.once("close", () => this.closeEventStream(response));
    request.raw.once("error", () => this.closeEventStream(response));

    if (history) {
      this.transcript.update(this.messages);
      this.writeEvent(response, { type: "history", version: this.historyVersion });
    }
    // A paged client already has the final output in its snapshot. Replaying
    // it here would also resend a potentially large answer on every reconnect.
    if (this.latestTurnEvent && (!history || this.activeTurn)) this.writeEvent(response, this.latestTurnEvent);
    if (this.latestActivityEvent) {
      this.writeEvent(response, this.latestActivityEvent);
    }
    if (!this.eventStreams.has(response)) return reply;
    try {
      const stop = this.host.subscribe((brokerEvent) => {
        const event = this.translateBrokerEvent(brokerEvent);
        if (event) this.writeEvent(response, event);
      });
      // subscribe can replay retained events synchronously and close the stream.
      if (this.eventStreams.has(response)) unsubscribe = stop;
      else stop();
    } catch {
      this.destroyEventStream(response);
    }
    return reply;
  }

  private completedTurnDuration(previousLeafId: string | null | undefined): number | undefined {
    const branch = this.host.session.sessionManager?.getBranch();
    if (!branch || previousLeafId === undefined) return;
    const previousIndex = previousLeafId === null ? -1 : branch.findIndex((entry) => entry.id === previousLeafId);
    if (previousLeafId !== null && previousIndex === -1) return;

    const newEntries = branch.slice(previousIndex + 1);
    const lastUser = newEntries.findLast((entry) => entry.type === "message" && entry.message.role === "user");
    const execution = findCompletedExecutions(newEntries).at(-1);
    return execution && execution.user === lastUser ? execution.durationMs : undefined;
  }

  startTurn(
    message: string,
    clientId: string | undefined,
    context?: SessionPortTurnContext,
  ): { id: string; status: "running" } | undefined {
    if (this.activeTurn) return undefined;
    const previousLeafId = this.host.session.sessionManager?.getLeafId();

    const turn: ActiveTurn = {
      id: randomUUID(),
      historyStart: this.transcript.update(this.messages).end,
      ...(clientId !== undefined ? { clientId } : {}),
      ...(context !== undefined ? { context } : {}),
    };
    this.activeTurn = turn;
    this.assistantTextSeen = false;
    this.hasStartedModelTurn = false;
    this.setActivity("processing", false);
    // The running event carries the submission so every attached client can render
    // the user line; the submitter recognizes itself via clientId.
    this.publishTurn(turn.id, "running", {
      message,
      ...(clientId !== undefined ? { clientId } : {}),
    });

    // Give Session Port callers a microtask checkpoint to associate the accepted
    // turnId before even a synchronously failing Host can publish a terminal event.
    queueMicrotask(() => {
      queueMicrotask(() => {
        void (async () => {
          let failed = false;
          let failure: unknown;
          let output: string | undefined;
          try {
            output = await this.host.prompt(message);
            await this.host.waitForIdle();
          } catch (error) {
            failed = true;
            failure = error;
          }

          const abortResult = turn.abortAttempt
            ? await turn.abortAttempt
            : undefined;
          if (abortResult?.ok) {
            this.publishTurn(turn.id, "aborted");
          } else if (failed) {
            this.log.error({ err: failure, turnId: turn.id }, "Agent turn failed");
            this.publishTurn(turn.id, "failed", { error: failureMessage(failure) });
          } else {
            try {
              const warning = turn.rejectedUiRequests?.size ? [
                "部分操作未执行，请在浏览器中重试：",
                ...[...turn.rejectedUiRequests].map(title => `- ${title}`),
              ].join("\n") : undefined;
              const durationMs = this.completedTurnDuration(previousLeafId);
              this.publishTurn(turn.id, "completed", {
                output: warning ? [output, warning].filter(Boolean).join("\n\n") : output ?? null,
                ...(durationMs !== undefined ? { durationMs } : {}),
                ...(warning ? { warnings: [warning] } : {}),
              });
            } catch (error) {
              this.log.error({ err: error, turnId: turn.id }, "Agent turn failed");
              this.publishTurn(turn.id, "failed", {
                error: failureMessage(error),
              });
            }
          }
          if (this.activeTurn === turn) this.activeTurn = undefined;
        })();
      });
    });

    return { id: turn.id, status: "running" };
  }

  respond(response: HttpUiResponse): void {
    this.host.uiBroker.respond(response);
  }

  async abortTurn(
    turnId: string,
  ): Promise<"not_found" | "aborting" | "failed"> {
    const turn = this.activeTurn;
    if (!turn || turn.id !== turnId) return "not_found";

    if (!turn.abortAttempt) {
      this.publishTurn(turn.id, "aborting");
      turn.abortAttempt = this.host.abort().then<AbortAttempt, AbortAttempt>(
        () => ({ ok: true }),
        (error: unknown) => ({ ok: false, error }),
      );
    }

    const attempt = turn.abortAttempt;
    const result = await attempt;
    if (result.ok) return "aborting";

    this.log.error(
      { err: result.error, turnId: turn.id },
      "Agent turn abort failed",
    );
    if (this.activeTurn === turn && turn.abortAttempt === attempt) {
      delete turn.abortAttempt;
      // No extras: re-sending the submission would make clients re-render it.
      this.publishTurn(turn.id, "running");
    }
    return "failed";
  }

  closeEventStreams(): void {
    for (const response of this.eventStreams.keys()) {
      this.closeEventStream(response);
      response.end();
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;

    const attempt = (async () => {
      this.closeEventStreams();
      this.unsubscribeBrokerEvents();
      try {
        await this.host.abort();
      } finally {
        await this.host.dispose();
      }
    })();
    this.disposePromise = attempt;
    void attempt.catch(() => {
      if (this.disposePromise === attempt) this.disposePromise = undefined;
    });
    return attempt;
  }
}

function isCheckpointDiff(value: unknown): value is { checkpointId: string; patch: string } {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.checkpointId === "string" && typeof record.patch === "string";
}
