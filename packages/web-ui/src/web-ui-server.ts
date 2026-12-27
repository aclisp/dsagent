import path from "node:path";
import multipart from "@fastify/multipart";
import { getDSCodeHome } from "@aclisp/dsagent-core/session-runtime";
import {
  createHttpAdapter,
  type CreateHttpAdapterServerOptions,
} from "@aclisp/dsagent-http-adapter";
import type { ChatProvider } from "@aclisp/dsagent-chat-client";
import type { SessionPosition, WorkspaceScheduler } from "@aclisp/dsagent-core/session-runtime";
import type { FastifyInstance } from "fastify";
import { ArtifactPublications } from "./artifact-publications.ts";
import { renderWebUiPage } from "./chat-page.ts";
import { readWebAsset } from "./web-assets.ts";
import { prepareBackgroundServices, type WebBackgroundServices } from "./background-services.ts";
import { registerFileRoutes } from "./files.ts";
import { CHAT_FONT_ASSETS, type ContinuationAccess } from "./continuation-access.ts";
import {
  assertValidScheduleTimezone,
  resolveConfiguredTimezone,
} from "./task-scheduler.ts";

export interface CreateWebUiServerOptions
  extends CreateHttpAdapterServerOptions {
  chatAgentName: string;
  maxUploadBytes: number;
  /** Scheduler timezone. Defaults to TZ or Asia/Shanghai. */
  timezone?: string;
  /** Preferred multi-Provider form. All Providers share one Session Port. */
  chatProviders?: readonly ChatProvider[];
  onChatProviderStarted?: (providerId: string) => void;
  /** Browser-only embedding, without background services. */
  continuationMode?: boolean;
  continuationAccess?: ContinuationAccess;
  deferBackgroundServices?: boolean;
  strictBackgroundStartup?: boolean;
  sharedScheduler?: WorkspaceScheduler | null;
  coordinationDirectory?: string;
  onBackgroundServices?: (services: WebBackgroundServices) => void;
  onBackgroundNotice?: (message: string) => void;
  initialPosition?: SessionPosition | null;
}

export async function createWebUiServer(
  options: CreateWebUiServerOptions,
): Promise<FastifyInstance> {
  const {
    chatAgentName,
    maxUploadBytes,
    timezone,
    chatProviders,
    onChatProviderStarted,
    continuationMode, continuationAccess, deferBackgroundServices, strictBackgroundStartup, sharedScheduler,
    coordinationDirectory, onBackgroundServices, onBackgroundNotice,
    initialPosition,
    ...httpAdapterOptions
  } = options;
  const firstWorkspaceId = Object.keys(options.workspaces)[0];
  const firstWorkspacePath =
    firstWorkspaceId === undefined ? undefined : options.workspaces[firstWorkspaceId];
  if (firstWorkspaceId === undefined || firstWorkspacePath === undefined) {
    throw new Error("The Web UI Server requires at least one workspace");
  }

  const providers = chatProviders === undefined ? [] : [...chatProviders];
  const artifacts = new ArtifactPublications(path.join(getDSCodeHome(), ".artifact-publications"), options.workspaces);
  let sessionControl: import("@aclisp/dsagent-http-adapter").HttpSessionControl | undefined;
  const { server, sessionPort } = createHttpAdapter({
    ...httpAdapterOptions,
    artifactCommand: (args, context, signal) => artifacts.command(args, context, signal),
    scheduledTaskWorkspaces: continuationMode || sharedScheduler === null ? [] : [firstWorkspaceId],
    onSessionControl: control => { sessionControl = control; httpAdapterOptions.onSessionControl?.(control); },
  });
  continuationAccess?.register(server);
  await server.register(multipart);
  const resolveWorkspace = (id: string) => continuationAccess
    ? continuationAccess.matches(id) ? firstWorkspacePath : undefined
    : options.workspaces[id];
  registerFileRoutes(server, options.workspaces, { maxUploadBytes, resolveWorkspace });
  artifacts.registerRoutes(server);

  // In continuation mode the URL credential does not identify the live workspace.
  const workspaceKey = continuationAccess ? firstWorkspaceId : undefined;
  server.get<{ Params: { workspaceId: string } }>(
    "/chat/:workspaceId",
    async (request, reply) => {
      if (!resolveWorkspace(request.params.workspaceId)) {
        return reply.code(404).send({ error: "workspace_not_found" });
      }
      const html = await readWebAsset("chat.html");
      return reply
        .header("Referrer-Policy", "no-referrer")
        .type("text/html; charset=utf-8")
        .send(renderWebUiPage(html, chatAgentName, workspaceKey));
    },
  );

  server.get<{ Params: { workspaceId: string } }>(
    "/debug/:workspaceId",
    async (request, reply) => {
      if (!resolveWorkspace(request.params.workspaceId)) {
        return reply.code(404).send({ error: "workspace_not_found" });
      }
      const html = await readWebAsset("index.html");
      return reply
        .header("Referrer-Policy", "no-referrer")
        .type("text/html; charset=utf-8")
        .send(renderWebUiPage(html, chatAgentName, workspaceKey));
    },
  );

  for (const script of ["chat.js", "chat-history.js"]) {
    server.get(`/${script}`, async (_request, reply) => {
      return reply.type("text/javascript; charset=utf-8").send(await readWebAsset(script));
    });
  }

  server.get("/chat-theme.js", async (_request, reply) => {
    const script = await readWebAsset("chat-theme.js");
    return reply.type("text/javascript; charset=utf-8").send(script);
  });

  server.get("/chat.css", async (_request, reply) => {
    const css = await readWebAsset("chat.css");
    return reply.type("text/css; charset=utf-8").send(css);
  });

  for (const name of CHAT_FONT_ASSETS) {
    server.get(`/${name}`, async (_request, reply) => {
      const asset = await readWebAsset(name);
      return reply
        .header("Cache-Control", "public, max-age=86400")
        .type(name.endsWith(".woff2") ? "font/woff2" : "text/plain; charset=utf-8")
        .send(asset);
    });
  }

  server.get("/marked.esm.js", async (_request, reply) => {
    const script = await readWebAsset("marked.esm.js");
    return reply.type("text/javascript; charset=utf-8").send(script);
  });

  server.get("/termino.js", async (_request, reply) => {
    const script = await readWebAsset("termino.js");
    return reply.type("text/javascript; charset=utf-8").send(script);
  });

  server.get("/app.js", async (_request, reply) => {
    const script = await readWebAsset("app.js");
    return reply.type("text/javascript; charset=utf-8").send(script);
  });

  server.get("/web-client.js", async (_request, reply) => {
    const script = await readWebAsset("web-client.js");
    return reply.type("application/javascript; charset=utf-8").send(script);
  });

  server.get("/style.css", async (_request, reply) => {
    const css = await readWebAsset("style.css");
    return reply.type("text/css; charset=utf-8").send(css);
  });

  server.get("/favicon.png", async (_request, reply) => {
    const favicon = await readWebAsset("favicon.png");
    return reply.type("image/png").send(favicon);
  });

  if (continuationMode) return server;

  const schedulerTimezone = resolveConfiguredTimezone(timezone ?? process.env.TZ);
  assertValidScheduleTimezone(schedulerTimezone);
  let background: WebBackgroundServices | undefined;
  server.addHook("preClose", async () => { await background?.close(); });
  try {
    if (initialPosition !== undefined) await sessionControl!.activate(firstWorkspaceId, initialPosition);
    background = await prepareBackgroundServices({
      workspaceId: firstWorkspaceId, workspacePath: firstWorkspacePath, sessionPort,
      providers, timezone: schedulerTimezone, strict: strictBackgroundStartup ?? false,
      ...(sharedScheduler !== undefined ? { sharedScheduler } : {}),
      logger: server.log,
      ...(coordinationDirectory ? { coordinationDirectory } : {}),
      ...(onChatProviderStarted ? { onProviderStarted: onChatProviderStarted } : {}),
      ...(onBackgroundNotice ? { onNotice: onBackgroundNotice } : {}),
      onOwnershipLost: error => {
        onBackgroundNotice?.(error.message);
        void server.close().catch(() => undefined);
      },
    });
    onBackgroundServices?.(background);
    if (!deferBackgroundServices) background.start();
    return server;
  } catch (error) {
    await server.close();
    throw error;
  }
}
