import type { ServerResponse } from "node:http";
import type { FastifyInstance, FastifyRequest } from "fastify";

export const CHAT_FONT_ASSETS = [
  "iosevka-400-normal.woff2", "iosevka-500-normal.woff2", "iosevka-600-normal.woff2", "iosevka-700-normal.woff2",
  "iosevka-400-italic.woff2", "iosevka-700-italic.woff2",
  "iosevka-LICENSE.txt",
];

const PUBLIC_ROUTES = new Set([
  ...CHAT_FONT_ASSETS.map(name => `/${name}`),
  "/health", "/s/:token", "/s/:token/*",
  "/chat.js", "/chat-history.js", "/chat-theme.js", "/chat.css", "/marked.esm.js", "/termino.js",
  "/app.js", "/style.css", "/favicon.png", "/web-client.js",
]);
const LINK_ROUTES = new Set(["/chat/:workspaceId", "/debug/:workspaceId", "/share/:workspaceId/*"]);
const EVENT_STREAM_ROUTE = "/v1/sessions/:sessionId/events";

/** The TUI-owned listener has one mutable browser credential, independent of its workspace. */
export class ContinuationAccess {
  private id: string | undefined;
  private readonly responses = new Set<ServerResponse>();

  constructor(id: string) { this.id = id; }

  matches(id: unknown): boolean { return this.id !== undefined && id === this.id; }

  enable(id: string): void { this.id = id; }

  revoke(): void {
    this.id = undefined;
    // This includes hijacked SSE replies as well as ordinary in-flight responses.
    for (const response of this.responses) response.destroy();
    this.responses.clear();
  }

  register(server: FastifyInstance): void {
    const admitted = new WeakMap<FastifyRequest, string>();
    server.addHook("onRequest", async (request, reply) => {
      const route = request.routeOptions.url ?? "";
      if (PUBLIC_ROUTES.has(route)) return;
      const id = this.id;
      let credential: unknown = request.headers["x-dscode-web-key"];
      if (LINK_ROUTES.has(route)) {
        credential = (request.params as { workspaceId?: string } | undefined)?.workspaceId;
      } else if (route === EVENT_STREAM_ROUTE && request.method === "GET") {
        // Native EventSource cannot send a custom header.
        credential = (request.query as { linkId?: unknown } | undefined)?.linkId;
      }
      reply.header("Cache-Control", "no-store");
      if (id === undefined || credential !== id) return reply.code(404).send({ error: "not_found" });
      admitted.set(request, id);
      const response = reply.raw;
      this.responses.add(response);
      response.once("close", () => this.responses.delete(response));
    });
    server.addHook("preHandler", async (request, reply) => {
      // Body parsing can yield between admission and invoking a mutation handler.
      const id = admitted.get(request);
      if (id !== undefined && !this.matches(id)) return reply.code(404).send({ error: "not_found" });
    });
  }
}
