import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseRuntimeArgs } from "../packages/core/src/runtime-options.ts";

describe("parseRuntimeArgs", () => {
  const original = {
    provider: process.env.DSCODE_PROVIDER,
    model: process.env.DSCODE_MODEL,
    effort: process.env.DSCODE_EFFORT,
    transport: process.env.DSCODE_TRANSPORT,
    promptContract: process.env.DSCODE_PROMPT_CONTRACT,
    permission: process.env.DSCODE_PERMISSION,
    sandbox: process.env.DSCODE_SANDBOX,
  };

  beforeEach(() => {
    process.env.DSCODE_PROVIDER = "deepseek";
    delete process.env.DSCODE_PROMPT_CONTRACT;
  });

  afterEach(() => {
    restore("DSCODE_PROVIDER", original.provider);
    restore("DSCODE_MODEL", original.model);
    restore("DSCODE_EFFORT", original.effort);
    restore("DSCODE_TRANSPORT", original.transport);
    restore("DSCODE_PROMPT_CONTRACT", original.promptContract);
    restore("DSCODE_PERMISSION", original.permission);
    restore("DSCODE_SANDBOX", original.sandbox);
  });

  it("rejects the removed planning permission in flags and environment", () => {
    delete process.env.DSCODE_PERMISSION;
    expect(() => parseRuntimeArgs(["--permission", "plan"])).toThrow();
    process.env.DSCODE_PERMISSION = "plan";
    expect(() => parseRuntimeArgs([])).toThrow();
  });

  it("injects the DeepSeek provider and leaves effort defaults to the session runtime", () => {
    delete process.env.DSCODE_MODEL;
    delete process.env.DSCODE_EFFORT;
    delete process.env.DSCODE_TRANSPORT;
    delete process.env.DSCODE_PERMISSION;
    delete process.env.DSCODE_SANDBOX;
    const parsed = parseRuntimeArgs(["--print", "inspect this repo"]);

    expect(parsed.options).toMatchObject({
      providerId: "deepseek",
      modelId: "deepseek-flash",
      transport: "responses",
      promptContract: "engineering",
      permission: "auto",
      sandbox: "workspace-write",
      activeTools: ["read", "exec_command", "write_stdin", "apply_patch", "codemode"],
      toolsExplicit: false,
    });
    expect(parsed.piArgs).toContain("deepseek");
    expect(parsed.piArgs).not.toContain("--thinking");
    expect(parsed.options.effort).toBeUndefined();
    expect(parsed.piArgs).not.toContain("--tools");
    expect(parsed.piArgs).toContain("inspect this repo");
  });

  it.each(["openai-codex", "openai"])("selects the default %s model without overriding saved effort", (providerId) => {
    delete process.env.DSCODE_MODEL;
    delete process.env.DSCODE_EFFORT;
    const parsed = parseRuntimeArgs(["--provider", providerId, "inspect this image"]);

    expect(parsed.options).toMatchObject({
      providerId,
      modelId: "gpt-6.1-terra",
    });
    expect(parsed.piArgs).toEqual(
      expect.arrayContaining([
        "--provider",
        providerId,
        "--model",
        "gpt-6.1-terra",
      ]),
    );
    expect(parsed.piArgs).not.toContain("--thinking");
  });

  it.each(["openai-codex", "openai"])("preserves explicit %s model selections", (providerId) => {
    process.env.DSCODE_MODEL = "gpt-5.6-sol";
    expect(parseRuntimeArgs(["--provider", providerId]).options.modelId).toBe("gpt-5.6-sol");
    expect(parseRuntimeArgs(["--provider", providerId, "--model", "gpt-5.6-terra"]).options.modelId)
      .toBe("gpt-5.6-terra");
  });

  it("uses the prompt contract environment default and lets the CLI override it", () => {
    process.env.DSCODE_PROMPT_CONTRACT = "none";

    expect(parseRuntimeArgs([]).options.promptContract).toBe("none");
    expect(parseRuntimeArgs(["--prompt-contract", "engineering"]).options.promptContract)
      .toBe("engineering");
  });

  it.each([
    { providerId: "anthropic", modelId: "claude-opus-5-5" },
    { providerId: "openrouter", modelId: "moonshotai/kimi-k2.7-code" },
    { providerId: "minimax", modelId: "MiniMax-M3" },
    { providerId: "opencode-go", modelId: "kimi-k3.1-pro" },
  ])("selects $providerId with the default $modelId model", ({ providerId, modelId }) => {
    delete process.env.DSCODE_MODEL;
    delete process.env.DSCODE_EFFORT;
    const parsed = parseRuntimeArgs(["--provider", providerId]);
    expect(parsed.options).toMatchObject({
      providerId,
      modelId,
    });
    expect(parsed.piArgs).toEqual(
      expect.arrayContaining([
        "--provider",
        providerId,
        "--model",
        modelId,
      ]),
    );
    expect(parsed.piArgs).not.toContain("--thinking");
  });

  it("lets either CLI effort alias override the environment, with the last flag winning", () => {
    process.env.DSCODE_EFFORT = "max";
    expect(parseRuntimeArgs([]).options.effort).toBe("max");
    for (const flags of [
      ["--effort", "low", "--thinking=high"],
      ["--thinking", "low", "--effort=high"],
    ]) {
      const parsed = parseRuntimeArgs(flags);
      expect(parsed.options.effort).toBe("high");
      expect(parsed.piArgs.slice(0, 2)).toEqual(["--thinking", "high"]);
      expect(parsed.piArgs.filter((flag) => flag === "--thinking")).toHaveLength(1);
    }
  });

  it("validates explicit effort and keeps environment overrides when switching provider", () => {
    process.env.DSCODE_EFFORT = "low";
    expect(parseRuntimeArgs(["--provider", "openai"]).options.effort).toBe("low");
    expect(() => parseRuntimeArgs(["--effort", "invalid"])).toThrow();
    process.env.DSCODE_EFFORT = "invalid";
    expect(() => parseRuntimeArgs([])).toThrow();
    expect(parseRuntimeArgs(["--thinking", "off"]).options.effort).toBe("off");
  });

  it("accepts friendly Kimi and Grok provider aliases", () => {
    const kimi = parseRuntimeArgs(["--provider", "kimi"]);
    expect(kimi.options).toMatchObject({
      providerId: "kimi-coding",
      modelId: "kimi-for-coding",
    });
    const grok = parseRuntimeArgs(["--provider", "grok"]);
    expect(grok.options).toMatchObject({ providerId: "xai", modelId: "grok-4.5" });
  });

  it("maps DSCode flags while preserving Pi session and JSON flags", () => {
    const parsed = parseRuntimeArgs([
      "--permission=ask",
      "--sandbox",
      "read-only",
      "--effort",
      "high",
      "--mode",
      "json",
      "--continue",
    ]);
    expect(parsed.options).toMatchObject({
      permission: "ask",
      sandbox: "read-only",
      activeTools: ["read", "exec_command", "write_stdin", "apply_patch", "codemode"],
    });
    expect(parsed.piArgs).toEqual(
      expect.arrayContaining(["--thinking", "high", "--mode", "json", "--continue"]),
    );
    expect(parsed.piArgs).not.toContain("--tools");
  });

  it("leaves model selection to Pi unless the launch pins a provider or model", () => {
    delete process.env.DSCODE_PROVIDER;
    delete process.env.DSCODE_MODEL;
    for (const flags of [[], ["--effort", "high"], ["--no-session"], ["--continue"], ["-c"], ["--resume"], ["-r"], ["--session", "id"], ["--fork", "id"], ["--session-id", "id"]]) {
      const { piArgs } = parseRuntimeArgs(flags);
      expect(piArgs).not.toContain("--model");
      expect(piArgs).not.toContain("--provider");
    }
    expect(parseRuntimeArgs(["--continue", "--provider", "anthropic"]).piArgs).toContain("claude-opus-5-5");
    expect(parseRuntimeArgs(["--api-key", "test-key"]).piArgs).toContain("--model");
    process.env.DSCODE_MODEL = "custom-model";
    expect(parseRuntimeArgs(["--continue"]).piArgs).toContain("custom-model");
  });

  it("keeps an explicit tool selection in DSCode so late MCP tools can be registered", () => {
    const parsed = parseRuntimeArgs(["--tools", "read,mcp__fixture__echo", "inspect"]);
    expect(parsed.options.activeTools).toEqual(["read", "mcp__fixture__echo"]);
    expect(parsed.options.toolsExplicit).toBe(true);
    expect(parsed.piArgs).not.toContain("--tools");
  });

  it("maps YOLO mode to full access and one-run project trust", () => {
    const parsed = parseRuntimeArgs(["-y"]);
    expect(parsed.options.permission).toBe("full");
    expect(parsed.piArgs).toContain("--approve");

    const explicitlyUntrusted = parseRuntimeArgs(["-y", "--no-approve"]);
    expect(explicitlyUntrusted.options.permission).toBe("full");
    expect(explicitlyUntrusted.piArgs).toContain("--no-approve");
    expect(explicitlyUntrusted.piArgs).not.toContain("--approve");
  });

  it("makes --no-tools dominant regardless of argument order", () => {
    for (const args of [
      ["--no-tools", "--tools", "read,exec_command,mcp__fixture__echo"],
      ["--tools", "read", "--no-tools"],
    ]) {
      expect(parseRuntimeArgs(args).options).toMatchObject({ noTools: true, activeTools: [] });
    }
  });

  it("disables MCP independently and deduplicates selected tools", () => {
    const parsed = parseRuntimeArgs(["--tools", "read,read,mcp__fixture__echo", "--no-mcp"]);
    expect(parsed.options).toMatchObject({ noTools: false, noMcp: true, activeTools: ["read"] });
    expect(parsed.piArgs).not.toContain("--no-mcp");
    expect(parseRuntimeArgs([]).options).toMatchObject({ noTools: false, noMcp: false });
  });

  it("accepts version as a command without starting authentication", () => {
    expect(parseRuntimeArgs(["version"]).version).toBe(true);
    expect(parseRuntimeArgs(["--version"]).version).toBe(true);
  });
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
