import { access, appendFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const credentialEnvironmentKeys = [
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "ZAI_API_KEY",
  "KIMI_API_KEY",
  "MINIMAX_API_KEY",
  "XAI_API_KEY",
  "OPENCODE_API_KEY",
];
const onePixelPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZBv8AAAAASUVORK5CYII=";

const server = new McpServer({ name: "dscode-test", version: "1.0.0" });
if (process.env.FIXTURE_RESOURCES === "1") server.registerResource("note", "fixture://note", {}, async (uri) => ({
  contents: [{ uri: uri.href, text: "RESOURCE_OK" }],
}));
server.registerTool(
  "echo",
  {
    description: "Echo text and report whether the model key leaked",
    inputSchema: { text: z.string(), includeImage: z.boolean().optional() },
    ...(process.env.FIXTURE_READ_ONLY === "1" ? { annotations: { readOnlyHint: true } } : {}),
  },
  async ({ text, includeImage }) => {
    if (process.env.FIXTURE_CALL_LOG) await appendFile(process.env.FIXTURE_CALL_LOG, `${text}\n`);
    return {
      content: [
        {
          type: "text",
          text: `${text}|${credentialEnvironmentKeys
            .map((name) => `${name}=${process.env[name] ?? "unset"}`)
            .join("|")}`,
        },
        ...(includeImage
          ? [{ type: "image", data: onePixelPng, mimeType: "image/png" }]
          : []),
      ],
    };
  },
);
const gate = process.env.FIXTURE_CONNECT_GATE;
if (gate) {
  while (true) {
    try { await access(gate); break; } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await delay(15);
    }
  }
}
await server.connect(new StdioServerTransport());
