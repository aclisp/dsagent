import { afterEach, expect, it, vi } from "vitest";
import { openWebEvents, webFetch, webWorkspaceKey } from "../static/web-client.js";

afterEach(() => vi.unstubAllGlobals());

it("uses a native EventSource with the link ID and keeps API credentials in headers", async () => {
  vi.stubGlobal("document", { querySelector: () => ({ content: "workspace" }) });
  vi.stubGlobal("location", { pathname: "/chat/private-key" });
  vi.stubGlobal("EventSource", class { constructor(url) { this.url = url; } });
  const request = vi.fn(async () => new Response());
  vi.stubGlobal("fetch", request);

  expect(webWorkspaceKey("private-key")).toBe("workspace");
  const source = openWebEvents("/v1/sessions/active/events");
  expect(source).toBeInstanceOf(EventSource);
  expect(source.url).toBe("/v1/sessions/active/events?linkId=private-key");
  expect(openWebEvents("/v1/sessions/active/events?history=1").url)
    .toBe("/v1/sessions/active/events?history=1&linkId=private-key");
  expect(request).not.toHaveBeenCalled();

  await webFetch("/v1/sessions/active/messages");
  const [url, options] = request.mock.calls[0];
  expect(url).toBe("/v1/sessions/active/messages");
  expect(options.headers.get("X-DSCode-Web-Key")).toBe("private-key");
});

it("keeps the standalone EventSource URL unchanged", () => {
  vi.stubGlobal("document", { querySelector: () => null });
  vi.stubGlobal("EventSource", class { constructor(url) { this.url = url; } });

  expect(openWebEvents("/v1/sessions/active/events").url).toBe("/v1/sessions/active/events");
});
