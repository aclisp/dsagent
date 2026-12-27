import { randomUUID } from "node:crypto";
import path from "node:path";
import type { DSCodeRuntimeOptions, SessionHandoff, SessionPosition } from "@aclisp/dsagent-core";
import cors from "@fastify/cors";
import Fastify, {
  type FastifyInstance,
  type FastifyLoggerOptions,
} from "fastify";
import type { ArtifactCommand } from "./artifact-command.ts";
import { validHistoryQuery, type HistoryQuery } from "./session-history.ts";
import {
  PersistedSessionAlreadyExistsError,
  PersistedSessionNotFoundError,
  createAgentSessionHost,
  listPersistedSessions,
  parseHttpRuntimeArgs,
  type PersistedSessionSummary,
} from "./agent-session-host.ts";
import {
  SessionController,
  type HttpAdapterServerHost,
  type HttpSessionDescriptor,
} from "./session-controller.ts";
import type {
  SessionPort,
  SessionPortTurnEvent,
  SessionPortTurnListener,
  SessionPortTurnStartedEvent,
  SessionPortTurnStartedListener,
} from "./session-port.ts";
import {
  HttpUiResponseError,
  type HttpUiResponse,
} from "./ui-broker.ts";

export interface HttpAdapterHostFactoryOptions {
  cwd: string;
  sessionDir?: string;
  runtimeArgs?: readonly string[];
  runtimeOptions?: DSCodeRuntimeOptions;
  scheduledTasks?: boolean;
  artifactCommand?: ArtifactCommand;
  session:
    | { type: "persistent"; id: string; initialName?: string }
    | { type: "resume"; id: string; position?: SessionPosition };
}

export type HttpAdapterHostFactory = (
  options: HttpAdapterHostFactoryOptions,
) => Promise<HttpAdapterServerHost>;

export type PersistedSessionLister = (
  cwd: string,
) => Promise<PersistedSessionSummary[]>;

export interface CreateHttpAdapterServerOptions {
  workspaces: Readonly<Record<string, string>>;
  sessionDir?: string;
  runtimeArgs?: readonly string[];
  runtimeOptions?: DSCodeRuntimeOptions;
  /** Internal capability supplied by the Scheduler composition layer. */
  scheduledTaskWorkspaces?: readonly string[];
  /** Publication capability supplied by the Web server for its sessions. */
  artifactCommand?: ArtifactCommand;
  createHost?: HttpAdapterHostFactory;
  listPersistedSessions?: PersistedSessionLister;
  /** Require ?workspaceId= on GET /v1/sessions and return only that workspace. */
  requireWorkspaceIdForSessionList?: boolean;
  /** Browser origins allowed to call /health and routes under /v1; omitted disables CORS. */
  corsOrigins?: readonly string[];
  logger?: boolean | FastifyLoggerOptions;
  /** Prepare a continuation without accepting HTTP or producer submissions yet. */
  deferAdmission?: boolean;
  /** Explicit TUI name to use for fresh sessions during a Web continuation. */
  newSessionName?: string;
  /** Internal composition hook; not exposed as an HTTP configuration API. */
  onSessionControl?: (control: HttpSessionControl) => void;
}

export interface HttpSessionControl {
  activate(workspaceId: string, position: SessionPosition | null): Promise<void>;
  openAdmission(): void;
  closeAdmission(): void;
  prepareTakeback(workspaceId: string): SessionHandoff;
  suspendForTakeback(workspaceId: string): SessionHandoff;
}

export interface HttpAdapter {
  server: FastifyInstance;
  sessionPort: SessionPort;
}

export type HttpSessionListEntry =
  | { workspaceId: string; active: true; session: HttpSessionDescriptor }
  | { workspaceId: string; active: false; session: PersistedSessionSummary | null };

interface CreateSessionBody {
  workspaceId: string;
  resumeSessionId?: string;
}

interface SessionParams {
  sessionId: string;
}

interface TurnBody {
  message: string;
  clientId?: string;
}

interface TurnParams extends SessionParams {
  turnId: string;
}

interface UiResponseParams extends SessionParams {
  requestId: string;
}

type UiResponseBody =
  | { confirmed: boolean }
  | { value: string }
  | { cancelled: true };

const createSessionBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["workspaceId"],
  properties: {
    workspaceId: { type: "string", minLength: 1 },
    resumeSessionId: { type: "string", minLength: 1 },
  },
} as const;

const turnBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["message"],
  properties: {
    message: { type: "string", minLength: 1 },
    clientId: { type: "string", minLength: 1 },
  },
} as const;

const uiResponseBodySchema = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["confirmed"],
      properties: { confirmed: { type: "boolean" } },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["value"],
      properties: { value: { type: "string" } },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["cancelled"],
      properties: { cancelled: { const: true } },
    },
  ],
} as const;

const CORS_METHODS = ["GET", "HEAD", "POST", "DELETE", "OPTIONS"];
const CORS_ALLOWED_HEADERS = ["Content-Type", "Accept"];
const CORS_MAX_AGE_SECONDS = 600;

function normalizeCorsOrigins(values: readonly string[] | undefined): string[] {
  if (values === undefined) return [];
  const origins = new Set<string>();
  for (const raw of values) {
    const value = raw.trim();
    if (value.length === 0) throw new Error("CORS origins must not contain blank entries");
    if (value === "*") throw new Error("CORS wildcard origin is not allowed");

    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error(`Invalid CORS origin: ${value}`);
    }
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.origin !== value
    ) {
      throw new Error(`CORS origin must be an exact HTTP(S) origin: ${value}`);
    }
    origins.add(value);
  }
  return [...origins];
}

function isCorsApiRequest(url: string): boolean {
  const pathname = url.split("?", 1)[0] ?? "";
  return pathname === "/health" || pathname.startsWith("/v1/");
}

export function createHttpAdapter(
  options: CreateHttpAdapterServerOptions,
): HttpAdapter {
  if (!options.runtimeOptions) parseHttpRuntimeArgs(options.runtimeArgs ?? []);
  const corsOrigins = normalizeCorsOrigins(options.corsOrigins);
  const server = Fastify({
    logger: options.logger ?? false,
    ajv: {
      customOptions: {
        coerceTypes: false,
        removeAdditional: false,
      },
    },
  });
  if (corsOrigins.length > 0) {
    server.register(cors, {
      delegator(request, callback) {
        if (!isCorsApiRequest(request.url)) {
          callback(null, { origin: false });
          return;
        }
        callback(null, {
          origin: corsOrigins,
          methods: CORS_METHODS,
          allowedHeaders: CORS_ALLOWED_HEADERS,
          credentials: false,
          maxAge: CORS_MAX_AGE_SECONDS,
        });
      },
    });
  }
  const workspaces = new Map<string, string>();
  for (const [id, cwd] of Object.entries(options.workspaces)) {
    if (id.trim().length === 0) throw new Error("Workspace ID must not be blank");
    if (cwd.trim().length === 0) throw new Error(`Workspace path is blank: ${id}`);
    workspaces.set(id, path.resolve(cwd));
  }

  const createHost: HttpAdapterHostFactory =
    options.createHost ??
    ((hostOptions) => createAgentSessionHost(hostOptions));
  const listSessions: PersistedSessionLister =
    options.listPersistedSessions ?? ((cwd) => listPersistedSessions(cwd, options.sessionDir));
  const sessions = new Map<string, SessionController>();
  const disposingSessions = new Map<string, SessionController>();
  // A normal browser /reload is DELETE then POST(resumeSessionId). Retain its
  // final handoff state at that boundary so stale TUI writes cannot redirect reload.
  // This is not a continuously updated crash-recovery record.
  const reloadHandoffs = new Map<string, SessionHandoff>();
  const activatingSessions = new Set<string>();
  const activatingWorkspaces = new Set<string>();
  const workspaceActivations = new Map<
    string,
    Promise<SessionController>
  >();
  const terminalTurnListeners = new Set<SessionPortTurnListener>();
  const turnStartedListeners = new Set<SessionPortTurnStartedListener>();
  let closing = false;
  let accepting = !options.deferAdmission;
  let admissionGeneration = 0;
  const unavailable = () => closing || !accepting;
  const admissionError = () => ({ error: closing ? "server_closing" : "server_starting" });

  const getSession = (sessionId: string): SessionController | undefined =>
    sessions.get(sessionId);

  const freshSession = (id: string, initialName: string | undefined): HttpAdapterHostFactoryOptions["session"] => ({
    type: "persistent", id, ...(initialName ? { initialName } : {}),
  });

  const getWorkspaceSession = (
    workspaceId: string,
    controllers: Iterable<SessionController> = sessions.values(),
  ): SessionController | undefined =>
    [...controllers].find(
      (controller) => controller.workspaceId === workspaceId,
    );

  const publishTerminalTurn = (event: SessionPortTurnEvent): void => {
    for (const listener of terminalTurnListeners) {
      try {
        const result = listener(event);
        if (result) {
          void result.catch((error: unknown) => {
            server.log.error(
              { err: error, turnId: event.turnId },
              "Session Port listener failed",
            );
          });
        }
      } catch (error) {
        server.log.error(
          { err: error, turnId: event.turnId },
          "Session Port listener failed",
        );
      }
    }
  };

  const publishTurnStarted = (event: SessionPortTurnStartedEvent): void => {
    for (const listener of turnStartedListeners) {
      try {
        const result = listener(event);
        if (result) {
          void result.catch((error: unknown) => {
            server.log.error(
              { err: error, turnId: event.turnId },
              "Session Port turn-start listener failed",
            );
          });
        }
      } catch (error) {
        server.log.error(
          { err: error, turnId: event.turnId },
          "Session Port turn-start listener failed",
        );
      }
    }
  };

  const createController = async (
    workspaceId: string,
    cwd: string,
    session: HttpAdapterHostFactoryOptions["session"],
  ): Promise<SessionController> => {
    const host = await createHost({
      ...(options.scheduledTaskWorkspaces?.includes(workspaceId) ? { scheduledTasks: true } : {}),
      ...(options.artifactCommand ? { artifactCommand: options.artifactCommand } : {}),
      cwd,
      session,
      ...(options.runtimeArgs !== undefined
        ? { runtimeArgs: options.runtimeArgs }
        : {}),
      ...(options.runtimeOptions ? { runtimeOptions: options.runtimeOptions } : {}),
      ...(options.sessionDir ? { sessionDir: options.sessionDir } : {}),
    });
    const controller = new SessionController(
      session.id,
      workspaceId,
      host,
      server.log,
      publishTerminalTurn,
    );
    sessions.set(session.id, controller);
    return controller;
  };

  const activateSession = (
    workspaceId: string,
    cwd: string,
    session: HttpAdapterHostFactoryOptions["session"],
  ): Promise<SessionController> => {
    activatingSessions.add(session.id);
    activatingWorkspaces.add(workspaceId);
    let activation!: Promise<SessionController>;
    activation = (async () => {
      try {
        return await createController(workspaceId, cwd, session);
      } finally {
        activatingSessions.delete(session.id);
        activatingWorkspaces.delete(workspaceId);
        if (workspaceActivations.get(workspaceId) === activation) {
          workspaceActivations.delete(workspaceId);
        }
      }
    })();
    workspaceActivations.set(workspaceId, activation);
    return activation;
  };

  const activateWorkspace = async (
    workspaceId: string,
  ): Promise<SessionController> => {
    if (closing) throw new Error("HTTP adapter is closing");
    if (workspaceId.trim().length === 0) {
      throw new Error("Workspace ID must not be blank");
    }
    const cwd = workspaces.get(workspaceId);
    if (!cwd) throw new Error(`Workspace not found: ${workspaceId}`);

    const active = getWorkspaceSession(workspaceId);
    if (active) return active;
    const pending = workspaceActivations.get(workspaceId);
    if (pending) return pending;
    if (getWorkspaceSession(workspaceId, disposingSessions.values())) {
      throw new Error(`Workspace session is being disposed: ${workspaceId}`);
    }

    let sessionId: string | undefined;
    let activation!: Promise<SessionController>;
    activatingWorkspaces.add(workspaceId);
    activation = (async () => {
      try {
        const summaries = await listSessions(cwd);
        const latest = summaries[0];
        sessionId = latest?.id ?? randomUUID();
        if (
          sessions.has(sessionId) ||
          disposingSessions.has(sessionId) ||
          activatingSessions.has(sessionId)
        ) {
          throw new Error(`Session is already active: ${sessionId}`);
        }
        activatingSessions.add(sessionId);
        const session: HttpAdapterHostFactoryOptions["session"] = latest
          ? { type: "resume", id: sessionId }
          : freshSession(sessionId, options.newSessionName);
        return await createController(workspaceId, cwd, session);
      } finally {
        if (sessionId !== undefined) activatingSessions.delete(sessionId);
        activatingWorkspaces.delete(workspaceId);
        if (workspaceActivations.get(workspaceId) === activation) {
          workspaceActivations.delete(workspaceId);
        }
      }
    })();
    workspaceActivations.set(workspaceId, activation);
    return activation;
  };

  const sessionPort: SessionPort = {
    async activate(workspaceId) {
      if (unavailable()) throw new Error("HTTP adapter is not accepting requests");
      const controller = await activateWorkspace(workspaceId);
      return { sessionId: controller.id };
    },
    async submitTurn(workspaceId, message, context) {
      if (unavailable()) throw new Error("HTTP adapter is not accepting requests");
      if (message.trim().length === 0) {
        throw new Error("Turn message must not be blank");
      }
      const generation = admissionGeneration;
      const controller = await activateWorkspace(workspaceId);
      if (unavailable() || generation !== admissionGeneration) {
        throw new Error("HTTP adapter is not accepting requests");
      }
      const turn = controller.startTurn(message, undefined, context);
      if (!turn) return { status: "busy" };
      publishTurnStarted({
        turnId: turn.id,
        ...(context !== undefined ? { context } : {}),
      });
      return { status: "accepted", turnId: turn.id };
    },
    subscribe(listener) {
      if (closing) throw new Error("HTTP adapter is closing");
      terminalTurnListeners.add(listener);
      return () => terminalTurnListeners.delete(listener);
    },
    subscribeTurnStarted(listener) {
      if (closing) throw new Error("HTTP adapter is closing");
      turnStartedListeners.add(listener);
      return () => turnStartedListeners.delete(listener);
    },
  };

  // Capture and suspend in the same tick. Requests already admitted are
  // represented by the sets/turns; suspension can be rolled back on cancellation.
  const suspendForTakeback = (workspaceId: string): SessionHandoff => {
    if (unavailable()) throw new Error("HTTP adapter is not accepting requests");
    if (activatingWorkspaces.size || disposingSessions.size) {
      throw new Error("Finish the Web session change before running /tui.");
    }
    const handoff = getWorkspaceSession(workspaceId)?.prepareTakeback() ?? { position: null };
    accepting = false;
    admissionGeneration++;
    return handoff;
  };
  options.onSessionControl?.({
    closeAdmission() { closing = true; },
    openAdmission() {
      if (closing) throw new Error("HTTP adapter is closing");
      accepting = true;
    },
    async activate(workspaceId, position) {
      if (closing) throw new Error("HTTP adapter is closing");
      const cwd = workspaces.get(workspaceId);
      if (!cwd) throw new Error(`Workspace not found: ${workspaceId}`);
      await activateSession(workspaceId, cwd, position
        ? { type: "resume", id: position.sessionId, position }
        : freshSession(randomUUID(), options.newSessionName));
    },
    suspendForTakeback,
    prepareTakeback(workspaceId) {
      const handoff = suspendForTakeback(workspaceId);
      closing = true;
      return handoff;
    },
  });

  server.addHook("onRequest", async (request, reply) => {
    if (unavailable()) return reply.code(503).send(admissionError());
  });

  server.get("/health", async () => ({ status: "ok" }));

  server.get<{ Querystring: { workspaceId?: string } }>(
    "/v1/sessions",
    async (request, reply) => {
      const { workspaceId } = request.query;
      if (options.requireWorkspaceIdForSessionList && !workspaceId?.trim()) {
        return reply.code(400).send({ error: "invalid_session_request" });
      }
      const scope = workspaceId?.trim();
      const cwd = scope ? workspaces.get(scope) : undefined;
      if (scope && !cwd) return reply.code(404).send({ error: "workspace_not_found" });
      const targets: [string, string][] =
        scope && cwd ? [[scope, cwd]] : [...workspaces.entries()];
      const entries: HttpSessionListEntry[] = [];
      for (const [entryWorkspaceId, entryCwd] of targets) {
        const active = [...sessions.values(), ...disposingSessions.values()].find(
          (controller) => controller.workspaceId === entryWorkspaceId,
        );
        if (active) {
          entries.push({ workspaceId: entryWorkspaceId, active: true, session: active.descriptor });
          continue;
        }
        let summaries: PersistedSessionSummary[];
        try {
          summaries = await listSessions(entryCwd);
        } catch (error) {
          request.log.error(
            { err: error, workspaceId: entryWorkspaceId },
            "Persisted session listing failed",
          );
          return reply.code(500).send({ error: "session_list_failed" });
        }
        entries.push({ workspaceId: entryWorkspaceId, active: false, session: summaries[0] ?? null });
      }
      return { sessions: entries };
    },
  );

  server.post<{ Body: CreateSessionBody }>(
    "/v1/sessions",
    {
      schema: { body: createSessionBodySchema },
      errorHandler(error, _request, reply) {
        if (error.validation) {
          return reply.code(400).send({ error: "invalid_session_request" });
        }
        throw error;
      },
    },
    async (request, reply) => {
      if (unavailable()) return reply.code(503).send(admissionError());
      const { workspaceId, resumeSessionId } = request.body;
      if (
        workspaceId.trim().length === 0 ||
        resumeSessionId?.trim().length === 0
      ) {
        return reply.code(400).send({ error: "invalid_session_request" });
      }

      const cwd = workspaces.get(workspaceId);
      if (!cwd) return reply.code(404).send({ error: "workspace_not_found" });

      const resumed = resumeSessionId !== undefined;
      const sessionId = resumeSessionId ?? randomUUID();
      if (
        sessions.has(sessionId) ||
        disposingSessions.has(sessionId) ||
        activatingSessions.has(sessionId)
      ) {
        return reply.code(409).send({ error: "session_already_active" });
      }

      const workspaceOccupied =
        activatingWorkspaces.has(workspaceId) ||
        [...sessions.values(), ...disposingSessions.values()].some(
          (controller) => controller.workspaceId === workspaceId,
        );
      if (workspaceOccupied) {
        return reply.code(409).send({ error: "workspace_session_active" });
      }

      try {
        const retained = resumed ? reloadHandoffs.get(sessionId) : undefined;
        const session: HttpAdapterHostFactoryOptions["session"] = resumed && retained?.position !== null
          ? { type: "resume", id: sessionId, ...(retained ? { position: retained.position } : {}) }
          : freshSession(sessionId, retained ? retained.sessionName : options.newSessionName);
        const controller = await activateSession(workspaceId, cwd, session);
        reloadHandoffs.clear();
        return reply.code(201).send({
          ...controller.descriptor,
          resumed,
        });
      } catch (error) {
        if (error instanceof PersistedSessionAlreadyExistsError) {
          return reply.code(409).send({ error: "session_already_exists" });
        }
        if (error instanceof PersistedSessionNotFoundError) {
          return reply
            .code(404)
            .send({ error: "persistent_session_not_found" });
        }
        request.log.error(
          { err: error, sessionId, workspaceId },
          "Agent session creation failed",
        );
        return reply.code(500).send({ error: "session_creation_failed" });
      }
    },
  );

  server.get<{ Params: SessionParams }>(
    "/v1/sessions/:sessionId",
    async (request, reply) => {
      const controller = getSession(request.params.sessionId);
      if (!controller) {
        return reply.code(404).send({ error: "session_not_found" });
      }
      return controller.descriptor;
    },
  );

  server.get<{ Params: SessionParams; Querystring: HistoryQuery }>(
    "/v1/sessions/:sessionId/messages",
    async (request, reply) => {
      const controller = getSession(request.params.sessionId);
      if (!controller) {
        return reply.code(404).send({ error: "session_not_found" });
      }
      const query = request.query;
      if (!validHistoryQuery(query)) return reply.code(400).send({ error: "invalid_history_query" });
      if (query.limit !== undefined || query.before !== undefined || query.after !== undefined) {
        reply.header("Cache-Control", "no-store");
        return controller.historyPage(query);
      }
      return { messages: controller.history };
    },
  );

  server.delete<{ Params: SessionParams }>(
    "/v1/sessions/:sessionId",
    async (request, reply) => {
      if (unavailable()) return reply.code(503).send(admissionError());
      const controller =
        getSession(request.params.sessionId) ??
        disposingSessions.get(request.params.sessionId);
      if (!controller) {
        return reply.code(404).send({ error: "session_not_found" });
      }

      if (sessions.delete(controller.id)) {
        disposingSessions.set(controller.id, controller);
      }
      try {
        await controller.dispose();
        if (options.runtimeOptions) {
          reloadHandoffs.clear();
          reloadHandoffs.set(controller.id, controller.getHandoff());
        }
        disposingSessions.delete(controller.id);
        return reply.code(204).send();
      } catch (error) {
        request.log.error(
          { err: error, sessionId: controller.id },
          "Agent session disposal failed",
        );
        return reply.code(500).send({ error: "session_disposal_failed" });
      }
    },
  );

  server.get<{ Params: SessionParams; Querystring: { history?: string } }>(
    "/v1/sessions/:sessionId/events",
    async (request, reply) => {
      if (unavailable()) return reply.code(503).send(admissionError());
      const controller = getSession(request.params.sessionId);
      if (!controller) {
        return reply.code(404).send({ error: "session_not_found" });
      }
      return controller.openEventStream(request, reply, request.query.history === "1");
    },
  );

  server.post<{ Params: SessionParams; Body: TurnBody }>(
    "/v1/sessions/:sessionId/turns",
    { schema: { body: turnBodySchema } },
    async (request, reply) => {
      if (unavailable()) return reply.code(503).send(admissionError());
      const controller = getSession(request.params.sessionId);
      if (!controller) {
        return reply.code(404).send({ error: "session_not_found" });
      }
      if (request.body.message.trim().length === 0) {
        return reply.code(400).send({ error: "invalid_message" });
      }

      const turn = controller.startTurn(
        request.body.message,
        request.body.clientId,
      );
      if (!turn) return reply.code(409).send({ error: "turn_in_progress" });
      return reply.code(202).send(turn);
    },
  );

  server.post<{ Params: UiResponseParams; Body: UiResponseBody }>(
    "/v1/sessions/:sessionId/ui-requests/:requestId/responses",
    {
      schema: { body: uiResponseBodySchema },
      errorHandler(error, _request, reply) {
        if (error.validation) {
          return reply.code(400).send({ error: "invalid_ui_response" });
        }
        throw error;
      },
    },
    async (request, reply) => {
      if (unavailable()) return reply.code(503).send(admissionError());
      const controller = getSession(request.params.sessionId);
      if (!controller) {
        return reply.code(404).send({ error: "session_not_found" });
      }

      const response = {
        requestId: request.params.requestId,
        ...request.body,
      } as HttpUiResponse;
      try {
        controller.respond(response);
        return reply.code(204).send();
      } catch (error) {
        if (error instanceof HttpUiResponseError) {
          const code = error.code === "not_found" ? 404 : 400;
          const bodyError =
            error.code === "not_found"
              ? "ui_request_not_found"
              : "invalid_ui_response";
          return reply.code(code).send({ error: bodyError });
        }
        request.log.error({ err: error }, "UI response failed");
        return reply.code(500).send({ error: "ui_response_failed" });
      }
    },
  );

  server.post<{ Params: TurnParams }>(
    "/v1/sessions/:sessionId/turns/:turnId/abort",
    async (request, reply) => {
      if (unavailable()) return reply.code(503).send(admissionError());
      const controller = getSession(request.params.sessionId);
      if (!controller) {
        return reply.code(404).send({ error: "session_not_found" });
      }

      const result = await controller.abortTurn(request.params.turnId);
      if (result === "not_found") {
        return reply.code(404).send({ error: "turn_not_found" });
      }
      if (result === "failed") {
        return reply.code(500).send({ error: "turn_abort_failed" });
      }
      return reply
        .code(202)
        .send({ id: request.params.turnId, status: "aborting" });
    },
  );

  server.addHook("preClose", async () => {
    closing = true;
    for (const controller of [
      ...sessions.values(),
      ...disposingSessions.values(),
    ]) {
      controller.closeEventStreams();
    }
  });

  server.addHook("onClose", async () => {
    await Promise.allSettled([...workspaceActivations.values()]);
    const controllers = new Set([
      ...sessions.values(),
      ...disposingSessions.values(),
    ]);
    sessions.clear();
    reloadHandoffs.clear();
    disposingSessions.clear();
    terminalTurnListeners.clear();
    turnStartedListeners.clear();
    const results = await Promise.allSettled(
      [...controllers].map((controller) => controller.dispose()),
    );
    for (const result of results) {
      if (result.status === "rejected") {
        server.log.error({ err: result.reason }, "Agent session disposal failed");
      }
    }
  });

  return { server, sessionPort };
}
