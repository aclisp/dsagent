import { expect, it } from "vitest";
import { ContinuationAccess } from "../src/continuation-access.ts";
import { createWebUiServer } from "../src/web-ui-server.ts";

it("serves the chat stylesheet's local fonts without a continuation credential", async () => {
  const server = await createWebUiServer({
    workspaces: { test: process.cwd() }, continuationMode: true,
    continuationAccess: new ContinuationAccess("test"), chatAgentName: "DSCode", maxUploadBytes: 1024,
  });
  try {
    const css = await server.inject("/chat.css");
    const fonts = [...css.body.matchAll(/url\("(\/[^"\s]+\.woff2)"\)/g)];
    expect(fonts.length).toBeGreaterThan(0);
    for (const [, url] of fonts) {
      const response = await server.inject(url!);
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("font/woff2");
      expect(response.rawPayload.toString("ascii", 0, 4)).toBe("wOF2");
    }
  } finally {
    await server.close();
  }
});
