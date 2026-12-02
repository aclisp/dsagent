import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isolatedRuntimeEnvironment, ptyInvocation } from "../scripts/pty.mjs";

describe("DSCode Pi integration", () => {
  let server: http.Server | undefined;
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-cli-mcp-"));
    await fs.writeFile(path.join(root, "mcp.json"), JSON.stringify({ mcpServers: {
      fixture: { exposure: "direct", command: process.execPath, args: [path.resolve("test/fixtures/mcp-server.mjs")] },
    } }));
  });

  afterEach(async () => {
    if (server?.listening) await new Promise<void>((resolve, reject) =>
      server!.close((error) => (error ? reject(error) : resolve())),
    );
    server = undefined;
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each(["src/cli.ts", "dist/bundle/cli.js"])("runs Pi MCP CLI without model auth or DSCode argument parsing (%s)", async (entry) => {
    const env = { PATH: process.env.PATH, HOME: root, DSCODE_HOME: root, DSCODE_PROVIDER: "invalid-for-model-parser", PI_OFFLINE: "1" };
    const result = await spawnCapture(process.execPath, [path.resolve(entry), "mcp", "add", "local", "-l", "--cwd", root, "--", process.execPath, "--version"], env, root);
    expect(result.exitCode, result.stderr).toBe(0);
    const config = JSON.parse(await fs.readFile(path.join(root, ".pi/mcp.json"), "utf8"));
    expect(config.mcpServers.local).toMatchObject({ command: process.execPath, args: ["--version"], cwd: root });
    await expect(fs.stat(path.join(root, ".dscode/mcp.json"))).rejects.toThrow();
  }, 15_000);

  it.each(["src/cli.ts", "dist/bundle/cli.js"])("selects the agent directory before reading DSCode settings and credentials (%s)", async (entry) => {
    const profile = path.join(root, "test profile");
    const inheritedHome = path.join(root, "inherited-home");
    const workspace = path.join(root, "workspace");
    const key = "profile-only-test-key";
    const authorizations: Array<string | undefined> = [];
    server = http.createServer((request, response) => {
      request.resume();
      authorizations.push(request.headers.authorization);
      respondOnce(response, { id: "msg_profile", type: "message", status: "completed", role: "assistant", content: [
        { type: "output_text", text: "profile response", annotations: [], logprobs: [] },
      ] });
    });
    const { port } = await listen(server);
    await Promise.all([fs.mkdir(profile), fs.mkdir(workspace)]);
    await fs.writeFile(path.join(profile, "config.json"), JSON.stringify({ deepseek: { baseUrl: `http://127.0.0.1:${port}` } }));
    await fs.writeFile(path.join(profile, "auth.json"), JSON.stringify({ deepseek: { type: "api_key", key } }));

    const result = await spawnCapture(process.execPath, [path.resolve(entry), "-C", workspace,
      "--agent-dir", "test profile", "--no-mcp", "--no-session", "-p", "reply once"], {
      ...isolatedRuntimeEnvironment(root, root), DSCODE_HOME: inheritedHome, DSCODE_CREDENTIALS_STORE: "file", PI_OFFLINE: "1",
    }, root);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("profile response");
    expect(authorizations).toEqual([`Bearer ${key}`]);
    await expect(fs.stat(inheritedHome)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(workspace, "test profile"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 15_000);

  it.each(["src/cli.ts", "dist/bundle/cli.js"])("uses the selected home for global MCP configuration and preserves child arguments (%s)", async (entry) => {
    const profile = path.join(root, "mcp profile");
    const discardedProfile = path.join(root, "discarded-profile");
    const inheritedHome = path.join(root, "inherited-home");
    const result = await spawnCapture(process.execPath, [path.resolve(entry), "--agent-dir", discardedProfile,
      "mcp", "add", "profile-server", `--agent-dir=${profile}`, "--", process.execPath, "--agent-dir", "child-argument"], {
      ...isolatedRuntimeEnvironment(root, root), DSCODE_HOME: inheritedHome, DSCODE_PROVIDER: "invalid-for-model-parser", PI_OFFLINE: "1",
    }, root);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(await fs.readFile(path.join(profile, "mcp.json"), "utf8"))).toMatchObject({
      mcpServers: { "profile-server": { command: process.execPath, args: ["--agent-dir", "child-argument"] } },
    });
    for (const directory of [discardedProfile, inheritedHome]) {
      await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    }
  }, 15_000);

  it("rejects a missing agent directory before running a command", async () => {
    const result = await spawnCapture(process.execPath, [path.resolve("dist/bundle/cli.js"), "--agent-dir", "--version"], {
      ...isolatedRuntimeEnvironment(root, root), PI_OFFLINE: "1",
    }, root);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("--agent-dir requires a directory");
  }, 15_000);

  it.skipIf(process.platform === "win32")("reopens the same session from the launch directory using the manual resume command", async () => {
    const launchCwd = await fs.realpath(root);
    const workspace = "resume workspace's $literal";
    const cwd = path.join(launchCwd, workspace);
    const profile = path.join(launchCwd, "resume profile");
    const sessions = path.join(profile, "sessions");
    const id = "0197f6e4-4cf9-7f44-a2d8-f8f7f49ee9d3";
    const timestamp = new Date().toISOString();
    await fs.mkdir(sessions, { recursive: true });
    await fs.mkdir(cwd);
    await fs.writeFile(path.join(sessions, `${timestamp.replaceAll(":", "-")}_${id}.jsonl`),
      `${JSON.stringify({ type: "session", version: 3, id, timestamp, cwd })}\n`);
    const entry = path.resolve("dist/bundle/cli.js");
    const env = { ...isolatedRuntimeEnvironment(root, root), DSCODE_CREDENTIALS_STORE: "file",
      DEEPSEEK_API_KEY: "test-only-key", PI_OFFLINE: "1", TERM: "xterm-256color", OSC7577_TOKEN: "fixture-resume-token",
      DSCODE_TEST_NODE: process.execPath, DSCODE_TEST_ENTRY: entry };
    async function quitAndReadResumeHint(command: string, args: string[]): Promise<string> {
      const terminal = ptyInvocation(command, args);
      const child = spawn(terminal.command, terminal.args, { cwd: launchCwd, env });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
      child.on("error", (error) => { output += error.message; });
      child.stdin.on("error", () => {});
      const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
      try {
        await vi.waitFor(() => expect(stripVTControlCharacters(output)).toContain("DeepSeek Flash"), { timeout: 5_000 });
        child.stdin.write(`${JSON.stringify({ text: "/quit\r" })}\n`);
        await vi.waitFor(() => expect(child.exitCode).not.toBeNull(), { timeout: 5_000 });
        expect(await closed, output).toBe(0);
        expect(output).not.toContain("\u001b]7577;");
        const screen = stripVTControlCharacters(output);
        expect(screen).not.toContain("Fork this session");
        const hint = /To resume this session:\s*(dscode [^\r\n]+)/.exec(screen)?.[1];
        if (!hint) throw new Error(`Missing DSCode resume hint:\n${screen}`);
        return hint;
      } finally {
        child.stdin.end();
        await closed;
      }
    }

    const hint = await quitAndReadResumeHint(process.execPath, [entry, "-C", workspace,
      "--agent-dir", profile, "--session", id, "--no-mcp", "--no-approve"]);
    expect(hint).toContain(`--session ${id}`);
    const reopened = await quitAndReadResumeHint("/bin/sh", ["-c",
      `dscode() { exec "$DSCODE_TEST_NODE" "$DSCODE_TEST_ENTRY" "$@"; }; ${hint}`]);
    expect(reopened).toBe(hint);
  }, 20_000);

  it.each(["src/cli.ts", "dist/bundle/cli.js"])("filters inherited but preserves configured model keys in Pi MCP CLI (%s)", async (entry) => {
    const probe = path.resolve("test/fixtures/mcp-credential-probe.mjs");
    const configuredKey = "explicit-server-key";
    await fs.writeFile(path.join(root, "mcp.json"), JSON.stringify({ mcpServers: {
      inherited: { command: process.execPath, args: [probe] },
      configured: { command: process.execPath, args: [probe, configuredKey], env: { DEEPSEEK_API_KEY: configuredKey } },
    } }));

    const result = await spawnCapture(process.execPath, [path.resolve(entry), "mcp", "list", "--json"], {
      PATH: process.env.PATH, HOME: root, DSCODE_HOME: root, PI_OFFLINE: "1", DEEPSEEK_API_KEY: "inherited-test-key",
    }, root);
    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      errors: [],
      servers: expect.arrayContaining([
        expect.objectContaining({ name: "inherited", state: "connected", tools: ["echo"] }),
        expect.objectContaining({ name: "configured", state: "connected", tools: ["echo"] }),
      ]),
    });
  }, 15_000);

  it.skipIf(process.platform === "win32")("masks the API key in the interactive /login flow", async () => {
    const key = "test-login-secret-not-for-display";
    const terminal = ptyInvocation(process.execPath, [path.resolve("dist/bundle/cli.js"),
      "--provider", "deepseek", "--model", "deepseek-flash", "--no-mcp", "--no-session", "--no-approve",
    ]);
    const child = spawn(terminal.command, terminal.args, {
      cwd: root,
      env: { ...isolatedRuntimeEnvironment(root, root), DSCODE_HOME: root, DSCODE_CREDENTIALS_STORE: "file",
        DEEPSEEK_API_KEY: "startup-only-key", PI_OFFLINE: "1", TERM: "xterm-256color" },
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.on("error", (error) => { output += error.message; });
    child.stdin.on("error", (error) => { output += error.message; });
    const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
    const send = (text: string) => child.stdin.write(`${JSON.stringify({ text })}\n`);
    const screen = () => stripVTControlCharacters(output);
    try {
      await vi.waitFor(() => expect(screen()).toContain("DeepSeek Flash"), { timeout: 5_000 });
      send("/login deepseek\r");
      await vi.waitFor(() => expect(screen()).toContain("Enter DeepSeek API key"), { timeout: 5_000 });
      const beforeTyping = output.length;
      send(key);
      await vi.waitFor(() => {
        const typed = stripVTControlCharacters(output.slice(beforeTyping));
        expect(typed.includes(key) || /•{8,}/u.test(typed), "API key input was not rendered").toBe(true);
      }, { timeout: 3_000 });
      expect(screen()).not.toContain(key);
      send("\r");
      await vi.waitFor(() => expect(screen()).toContain("Saved API key for DeepSeek"), { timeout: 5_000 });
      expect(JSON.parse(await fs.readFile(path.join(root, "auth.json"), "utf8"))).toMatchObject({
        deepseek: { type: "api_key", key },
      });
    } finally {
      child.stdin.end();
      await closed;
    }
    expect(screen()).not.toContain(key);
  }, 20_000);

  it.each(["src/cli.ts", "dist/bundle/cli.js"])("authenticates model requests with the configured keyring (%s)", async (entry) => {
    const authorizations: Array<string | undefined> = [];
    server = http.createServer((request, response) => {
      authorizations.push(request.headers.authorization);
      request.resume();
      respondOnce(response, { id: "msg_keyring", type: "message", status: "completed", role: "assistant", content: [
        { type: "output_text", text: "keyring response", annotations: [], logprobs: [] },
      ] });
    });
    const { port } = await listen(server);
    await fs.writeFile(path.join(root, "config.json"), JSON.stringify({ cli_auth_credentials_store: "keyring" }));
    const result = await spawnCapture(process.execPath, ["--import", path.resolve("test/fixtures/keyring-preload.mjs"), path.resolve(entry),
      "--provider", "deepseek", "--model", "deepseek-flash", "--base-url", `http://127.0.0.1:${port}`,
      "--no-tools", "--no-mcp", "--no-session", "--no-approve", "-p", "Check stored credentials",
    ], { ...isolatedRuntimeEnvironment(root, root), DSCODE_HOME: root, PI_OFFLINE: "1" }, root);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain("keyring response");
    expect(authorizations).toEqual(["Bearer keyring-only-test-key"]);
  }, 15_000);

  it("reports the active file credential and remaining sources after logout", async () => {
    const args = ["--import", path.resolve("test/fixtures/keyring-preload.mjs"), path.resolve("src/cli.ts")];
    const env = { PATH: process.env.PATH, HOME: root, DSCODE_HOME: root, DSCODE_ALLOW_HEADLESS_KEYRING: "1", DEEPSEEK_API_KEY: "env-secret" };
    const file = path.join(root, "auth.json");
    const saved = JSON.stringify({ deepseek: { type: "api_key", key: "local-secret" } });
    await fs.writeFile(file, saved);
    await fs.writeFile(path.join(root, "credential-metadata.json"), JSON.stringify({ version: 1, providers: { deepseek: { type: "api_key" } } }));
    const status = await spawnCapture(process.execPath, [...args, "auth", "status"], env, root);
    expect(status.exitCode, status.stderr).toBe(0);
    expect(status.stdout).toContain("Credential store: auto");
    expect(status.stdout).toContain("auth.json · also in keyring · DEEPSEEK_API_KEY");
    expect(await fs.readFile(file, "utf8")).toBe(saved);
    const logout = await spawnCapture(process.execPath, [...args, "logout", "deepseek"], env, root);
    expect(logout.exitCode, logout.stderr).toBe(0);
    expect(logout.stdout).toContain("from auth.json");
    expect(logout.stdout).toContain("keyring credential is still available");
    expect(logout.stdout).toContain("DEEPSEEK_API_KEY is still set");
    expect(status.stdout + logout.stdout).not.toMatch(/local-secret|env-secret|keyring-only-test-key/);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({});
  });

  it.each([
    { toolArgs: [], noTools: false },
    { toolArgs: ["--tools", "read,exec_command,write_stdin,apply_patch"], noTools: false },
    { toolArgs: ["--no-tools", "--tools", "read", "--permission", "ask"], noTools: true },
  ])("sends selected and discovered tools through CLI JSONL ($toolArgs)", async ({ toolArgs, noTools }) => {
    let payload: Record<string, any> | undefined;
    server = http.createServer(async (request, response) => {
      const body: Buffer[] = [];
      for await (const chunk of request) body.push(Buffer.from(chunk));
      payload = JSON.parse(Buffer.concat(body).toString("utf8")) as Record<string, any>;
      if (payload.tools?.some((tool: { type: string; name: string }) => tool.type === "custom" && tool.name !== "apply_patch")) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "Only apply_patch supports custom tools" } }));
        return;
      }
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });

      const message = {
        id: "msg_dscode_test",
        type: "message",
        status: "completed",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: "mock response",
            annotations: [],
            logprobs: [],
          },
        ],
      };
      sendEvent(response, {
        type: "response.created",
        response: { id: "resp_dscode_test", status: "in_progress", output: [] },
      });
      sendEvent(response, {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...message, status: "in_progress", content: [] },
      });
      sendEvent(response, {
        type: "response.output_text.delta",
        item_id: message.id,
        output_index: 0,
        content_index: 0,
        delta: "mock response",
        logprobs: [],
      });
      sendEvent(response, {
        type: "response.output_item.done",
        output_index: 0,
        item: message,
      });
      sendEvent(response, {
        type: "response.completed",
        response: {
          id: "resp_dscode_test",
          status: "completed",
          output: [message],
          usage: {
            input_tokens: 10,
            input_tokens_details: { cached_tokens: 4 },
            output_tokens: 3,
            output_tokens_details: { reasoning_tokens: 1 },
            total_tokens: 13,
          },
        },
      });
      response.end();
    });
    const address = await listen(server);
    const execution = await spawnCapture(
      process.execPath,
      [
        "src/cli.ts",
        "-C",
        root,
        ...toolArgs,
        "--base-url",
        `http://127.0.0.1:${address.port}`,
        "--network",
        "--sandbox",
        "danger-full-access",
        "--mode",
        "json",
        "--print",
        "--no-session",
        "--no-approve",
        "reply once",
      ],
      {
        ...process.env,
        DSCODE_HOME: root,
        DSCODE_SESSIONS_DIR: path.join(root, "sessions"),
        DSCODE_PROVIDER: "deepseek",
        DSCODE_MODEL: "deepseek-v4-flash",
        DEEPSEEK_API_KEY: "test-only-key",
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
      },
    );

    expect(execution.exitCode, execution.stderr).toBe(0);
    expect(execution.stderr).not.toContain("built-in extension `mcp` was not loaded");
    expect(execution.stdout).toContain("mock response");
    expect(payload?.model).toBe("deepseek-v4-flash");
    expect(payload).not.toHaveProperty("prompt_cache_key");
    expect(payload).not.toHaveProperty("include");
    expect(payload?.reasoning).toEqual({ effort: "max" });
    expect((payload?.tools ?? []).map((tool: { name: string }) => tool.name).sort()).toEqual(
      noTools ? [] : [...(toolArgs.length ? ["read", "exec_command", "write_stdin", "apply_patch"] : ["read", "exec_command", "write_stdin", "apply_patch", "codemode"]), "mcp__fixture__echo"].sort(),
    );
    if (!noTools && !toolArgs.length) {
      expect(payload?.tools.find((tool: { name: string }) => tool.name === "codemode"))
        .toMatchObject({ type: "function", parameters: { properties: { code: { type: "string" } } } });
      const codemode = payload?.tools.find((tool: { name: string }) => tool.name === "codemode");
      expect(codemode.description).not.toContain("need_content");
      expect(codemode.description).not.toContain("snapshot_id");
      expect(payload?.input[0]).toMatchObject({ role: "system", content: expect.stringContaining("discover web_search and web_fetch on demand") });
      expect(payload?.input[0].content).toContain("Commands execute locally on the host (shell: ");
      expect(payload?.input[0].content).not.toContain("this is the DSCode OS sandbox");
    }
    if (!noTools) {
      expect(payload?.tools.find((tool: { name: string }) => tool.name === "apply_patch"))
        .toMatchObject({ type: "function", parameters: { properties: { input: { type: "string" } } } });
    }
  }, 15_000);

  it.each(["src/cli.ts", "dist/bundle/cli.js"])("respects saved effort and explicit overrides through %s", async (entry) => {
    const payloads: Array<Record<string, any>> = [];
    server = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      payloads.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      respondOnce(response, { id: "msg_effort", type: "message", status: "completed", role: "assistant", content: [
        { type: "output_text", text: "Done", annotations: [], logprobs: [] },
      ] });
    });
    const port = (await listen(server)).port;
    await fs.writeFile(path.join(root, "config.json"), JSON.stringify({ cli_auth_credentials_store: "file" }));
    for (const scenario of [
      { settings: {}, env: undefined, flags: [], expected: "max" },
      { settings: { defaultThinkingLevel: "low" }, env: undefined, flags: [], expected: "low" },
      { settings: { defaultThinkingLevel: "low", modelThinkingLevels: { "deepseek/deepseek-flash": "high" } }, env: undefined, flags: [], expected: "high" },
      { settings: { modelThinkingLevels: { "deepseek/deepseek-flash": "high" } }, env: "low", flags: [], expected: "low" },
      { settings: { defaultThinkingLevel: "high" }, env: "max", flags: ["--thinking", "high", "--effort", "low"], expected: "low" },
    ]) {
      await fs.writeFile(path.join(root, "settings.json"), JSON.stringify({ cacheWarming: "off", ...scenario.settings }));
      const result = await spawnCapture(process.execPath, [
        entry, "-C", root, "--base-url", `http://127.0.0.1:${port}`, "--provider", "deepseek", "--model", "deepseek-flash",
        "--no-tools", "--no-mcp", "--no-extensions", "--no-session", "--no-approve", "-p", ...scenario.flags, "Check effort",
      ], {
        ...process.env, DSCODE_HOME: root, DSCODE_MODEL: "deepseek-flash", DSCODE_EFFORT: scenario.env,
        DEEPSEEK_API_KEY: "test-only-key", PI_OFFLINE: "1",
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(payloads.at(-1)?.reasoning, JSON.stringify(scenario)).toEqual({ effort: scenario.expected });
    }
    expect(payloads).toHaveLength(5);
  }, 20_000);

  it.each(["src/cli.ts", "dist/bundle/cli.js"])("launches a writable background CLI child from %s", async (entry) => {
    await fs.writeFile(path.join(root, "evidence.txt"), "FILE_EVIDENCE_SENTINEL");
    await fs.writeFile(path.join(root, "config.json"), JSON.stringify({ cli_auth_credentials_store: "file" }));
    const payloads: Array<Record<string, any>> = [];
    let parentStep = 0;
    let childStep = 0;
    let port = 0;
    let sequence = 0;
    server = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      payloads.push(payload);
      const parent = payload.model === "deepseek-flash";
      let tool: { name: string; args: Record<string, unknown> } | undefined;
      if (parent) {
        const history = JSON.stringify(payload.input);
        if (parentStep++ === 0) {
          tool = { name: "exec_command", args: {
            cmd: `dscode --base-url http://127.0.0.1:${port} --model deepseek-v4-pro --effort low --permission full --sandbox danger-full-access --network --tools read,apply_patch,exec_command,write_stdin --no-mcp --no-extensions --no-session --no-approve -p 'Create child.txt and verify the change'`,
            yield_time_ms: 0, timeout_ms: 0,
          } };
        } else if (parentStep === 2) {
          tool = { name: "read", args: { path: "evidence.txt" } };
        } else if (!history.includes("CHILD_DONE")) {
          const processId = /process_id: (\d+)/.exec(history)?.[1];
          tool = { name: "write_stdin", args: { process_id: processId, yield_time_ms: 2_000 } };
        }
      } else {
        // Keep the child busy while the parent's launch yields and its next tool runs.
        await new Promise(resolve => setTimeout(resolve, 100));
        if (childStep++ === 0) tool = { name: "apply_patch", args: { input: "*** Begin Patch\n*** Add File: child.txt\n+CHILD_EDIT_OK\n*** End Patch" } };
        else if (childStep === 2) tool = { name: "exec_command", args: { cmd: "printf CHILD_COMMAND_OK" } };
      }
      respondOnce(response, tool
        ? { id: `fc_${++sequence}`, call_id: `call_${sequence}`, type: "function_call", status: "completed", name: tool.name, arguments: JSON.stringify(tool.args) }
        : { id: `msg_${++sequence}`, type: "message", status: "completed", role: "assistant", content: [
          { type: "output_text", text: parent ? "Parent collected child findings" : "CHILD_DONE", annotations: [], logprobs: [] },
        ] });
    });
    port = (await listen(server)).port;
    const execution = await spawnCapture(process.execPath, [
      entry, "-C", root, "--base-url", `http://127.0.0.1:${port}`,
      "--model", "deepseek-flash", "--tools", "read,exec_command,write_stdin", "--no-mcp", "--no-extensions",
      "--permission", "full", "--sandbox", "read-only", "--effort", "high",
      "--mode", "json", "--print", "--no-session", "--no-approve", "Delegate and collect the result",
    ], { ...process.env, DSCODE_HOME: root, DSCODE_PROVIDER: "deepseek", DEEPSEEK_API_KEY: "test-only-key",
      PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0" });
    expect(execution.exitCode, execution.stderr).toBe(0);
    const events = execution.stdout.trim().split("\n").map(line => JSON.parse(line));
    const launched = events.find(event => event.type === "tool_execution_end" && event.toolName === "exec_command");
    expect(launched.result.details).toMatchObject({ running: true, sandbox: "trusted dscode" });
    expect(events.some(event => event.type === "tool_execution_end" && event.toolName === "read")).toBe(true);
    expect(execution.stdout).toContain("CHILD_DONE");
    expect(await fs.readFile(path.join(root, "child.txt"), "utf8")).toBe("CHILD_EDIT_OK\n");
    const children = payloads.filter(payload => payload.model === "deepseek-v4-pro");
    expect(children).toHaveLength(3);
    expect(children[0]!.reasoning.effort).toBe("low");
    expect(children[0]!.tools.map((tool: { name: string }) => tool.name).sort()).toEqual(["apply_patch", "exec_command", "read", "write_stdin"]);
    expect(JSON.stringify(children[2]!.input)).toContain("CHILD_COMMAND_OK");
  }, 20_000);

  it("returns a non-zero CI exit code on provider failure", async () => {
    server = http.createServer(async (_request, response) => {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "invalid test key" } }));
    });
    const address = await listen(server);
    const execution = await spawnCapture(
      process.execPath,
      [
        "src/cli.ts",
        "--base-url",
        `http://127.0.0.1:${address.port}`,
        "--mode",
        "json",
        "--print",
        "--no-session",
        "--no-approve",
        "this request must fail",
      ],
      {
        ...process.env,
        DSCODE_PROVIDER: "deepseek",
        DSCODE_MODEL: "deepseek-v4-flash",
        DEEPSEEK_API_KEY: "invalid-test-key",
        DSCODE_HOME: root,
        DSCODE_SESSIONS_DIR: path.join(root, "sessions"),
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
      },
    );

    expect(execution.exitCode).not.toBe(0);
    expect(`${execution.stdout}\n${execution.stderr}`).toContain("invalid test key");
  }, 15_000);
});

function sendEvent(response: http.ServerResponse, event: Record<string, unknown>): void {
  response.write(`data: ${JSON.stringify(event)}\n\n`);
}

function listen(server: http.Server): Promise<{ port: number }> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Could not resolve mock server address"));
        return;
      }
      resolve({ port: address.port });
    });
  });
}

function spawnCapture(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd = process.cwd(),
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
}

function respondOnce(response: http.ServerResponse, item: Record<string, any>): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  sendEvent(response, { type: "response.created", response: { id: "resp_child", status: "in_progress", output: [] } });
  sendEvent(response, { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } });
  if (item.type === "message") sendEvent(response, {
    type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0,
    delta: item.content[0].text, logprobs: [],
  });
  sendEvent(response, { type: "response.output_item.done", output_index: 0, item });
  sendEvent(response, { type: "response.completed", response: {
    id: "resp_child", status: "completed", output: [item],
    usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3,
      output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 13 },
  } });
  response.end();
}
