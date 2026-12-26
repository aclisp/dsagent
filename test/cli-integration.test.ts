import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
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

  describe.skipIf(process.platform === "win32")("OSC 7501 program status", () => {
    it.each([
      { title: "Allow MCP tool?", tool: "mcp__fixture__echo", input: { text: "MCP approval fixture" } },
      { title: "Run destructive command?", tool: "exec_command", input: { cmd: "rm -f unused-fixture.txt" } },
      { title: "Allow network access?", tool: "exec_command", input: { cmd: "curl http://127.0.0.1:9" }, sandbox: "workspace-write" },
      { title: "Allow exec_command?", tool: "exec_command", input: { cmd: "printf fixture" }, permission: "ask" },
      { title: "Apply approval-fixture.txt?", tool: "apply_patch", permission: "ask", approve: true,
        input: { input: "*** Begin Patch\n*** Add File: approval-fixture.txt\n+fixture\n*** End Patch" } },
    ])("reports and clears $title", async ({ title, tool, input, sandbox, permission, approve }) => {
      let toolIssued = false;
      server = http.createServer((request, response) => {
        request.resume();
        if (!toolIssued) {
          toolIssued = true;
          respondOnce(response, { id: "fc_approval", call_id: "call_approval", type: "function_call", status: "completed",
            name: tool, arguments: JSON.stringify(input) });
        } else {
          respondOnce(response, { id: "msg_approval", type: "message", status: "completed", role: "assistant", content: [
            { type: "output_text", text: "Approval resolved", annotations: [], logprobs: [] },
          ] });
        }
      });
      const { port } = await listen(server);
      const tui = spawnProgramStatusTui(root, ["--base-url", `http://127.0.0.1:${port}`,
        "--permission", permission ?? "auto", "--sandbox", sandbox ?? "danger-full-access", "--no-approve"]);
      try {
        await waitForTui(tui.output);
        tui.send("Use the fixture tool\r");
        await tui.waitForDialog(title, "permission");
        tui.send(approve ? "\r" : "\x1b");
        await tui.waitForState("done");

        if (approve) {
          const file = path.join(root, "approval-fixture.txt");
          expect((await fs.readFile(file, "utf8")).trim()).toBe("fixture");
          tui.send("/diff history\r");
          await tui.waitForDialog(/^Patch history — /, "question");
          tui.send("\x1b");
          await tui.waitForState("done");
          tui.send("/undo\r");
          await tui.waitForDialog(/^Undo .+\?$/, "permission");
          tui.send("\x1b");
          await tui.waitForState("done");
          expect((await fs.readFile(file, "utf8")).trim()).toBe("fixture");
        }
      } finally {
        tui.child.stdin.end();
        await tui.closed;
      }
    }, 20_000);

    it("reports project trust as a permission request before starting the TUI", async () => {
      await fs.mkdir(path.join(root, ".pi"));
      await fs.writeFile(path.join(root, ".pi", "settings.json"), "{}");
      const tui = spawnProgramStatusTui(root, ["--no-mcp"]);
      try {
        await tui.waitForDialog("Trust this DSCode project?", "permission");
        tui.send("\x1b");
        await tui.waitForState("idle");
      } finally {
        tui.child.stdin.end();
        await tui.closed;
      }
    }, 15_000);

    it("reports full access as permission and provider and base URL prompts as questions", async () => {
      const tui = spawnProgramStatusTui(root, ["--no-mcp", "--no-approve"]);
      try {
        await waitForTui(tui.output);
        for (const [command, title, kind] of [
          ["/permissions full", "Enable full access?", "permission"],
          ["/login", "Select a model provider", "question"],
          ["/base-url", "DeepSeek API base URL", "question"],
        ] as const) {
          tui.send(`${command}\r`);
          await tui.waitForDialog(title, kind);
          tui.send("\x1b");
          await tui.waitForState("idle");
        }
      } finally {
        tui.child.stdin.end();
        await tui.closed;
      }
    }, 20_000);
  });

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
    async function quitAndReadResumeHint(command: string, args: string[], changePermission = false): Promise<string> {
      const terminal = ptyInvocation(command, args);
      const child = spawn(terminal.command, terminal.args, { cwd: launchCwd, env });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
      child.on("error", (error) => { output += error.message; });
      child.stdin.on("error", () => {});
      const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
      try {
        await waitForTui(() => output);
        const send = (text: string) => child.stdin.write(`${JSON.stringify({ text: text + "\r" })}\n`);
        if (changePermission) {
          send("/permissions ask");
          await vi.waitFor(() => expect(stripVTControlCharacters(output)).toContain("Permission mode: ask"));
        }
        send("/permissions");
        await vi.waitFor(() => expect(stripVTControlCharacters(output)).toContain("permission: ask"));
        expect(stripVTControlCharacters(output)).toContain("sandbox: read-only");
        expect(stripVTControlCharacters(output)).toContain("network: enabled");
        child.stdin.write(`${JSON.stringify({ text: "/quit\r" })}\n`);
        await vi.waitFor(() => expect(child.exitCode).not.toBeNull(), { timeout: 5_000 });
        expect(await closed, output).toBe(0);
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
      "--agent-dir", profile, "--session", id, "--no-mcp", "--no-approve",
      "--permission", "full", "--sandbox", "read-only", "--network"], true);
    expect(hint).toContain(`--session ${id}`);
    expect(hint).not.toMatch(/--permission|--sandbox|--network/);
    const reopened = await quitAndReadResumeHint("/bin/sh", ["-c",
      `dscode() { exec "$DSCODE_TEST_NODE" "$DSCODE_TEST_ENTRY" "$@"; }; ${hint}`]);
    expect(reopened).toBe(hint);
  }, 20_000);

  describe.skipIf(process.platform === "win32")("OSC 7577 program resume", () => {
    const token = "fixture-resume-token";
    const id = "0197f6e4-4cf9-7f44-a2d8-f8f7f49ee9d3";
    const entry = path.resolve("dist/bundle/cli.js");
    const terminals: ReturnType<typeof spawnTui>[] = [];
    let base: string, cwd: string, profile: string, sessions: string, file: string;
    beforeEach(async () => {
      base = await fs.realpath(root);
      cwd = path.join(base, "OSC workspace's $literal");
      profile = path.join(base, "OSC profile");
      sessions = path.join(profile, "sessions");
      const timestamp = new Date().toISOString();
      file = path.join(sessions, `${timestamp.replaceAll(":", "-")}_${id}.jsonl`);
      await Promise.all([fs.mkdir(cwd), fs.mkdir(sessions, { recursive: true })]);
      await fs.writeFile(file, JSON.stringify({ type: "session", version: 3, id, timestamp, cwd }) + "\n");
      await fs.writeFile(path.join(profile, "config.json"), JSON.stringify({ cli_auth_credentials_store: "file" }));
      await fs.writeFile(path.join(profile, "auth.json"), JSON.stringify({ deepseek: { type: "api_key", key: "test-only-key" } }));
    });
    afterEach(async () => {
      for (const tui of terminals.splice(0)) {
        tui.child.stdin.end();
        await tui.closed;
      }
    });

    async function open(args: string[], directory: string, env: NodeJS.ProcessEnv, key = token) {
      const tui = spawnTui(process.execPath, [entry, ...args], directory, { ...env, TERM: "xterm-256color", OSC7577_TOKEN: key });
      terminals.push(tui);
      await waitForTui(tui.output);
      const send = (text: string) => tui.child.stdin.write(JSON.stringify({ text: text + "\r" }) + "\n");
      const reports = () => decodeOsc7577(tui.output(), key);
      const last = async (kind: Osc7577Report["kind"]) => {
        await vi.waitFor(() => expect(reports().at(-1)?.kind).toBe(kind), { timeout: 5000 });
        return reports().at(-1)!;
      };
      return { ...tui, send, reports, last, async quit() {
        send("/quit");
        expect((await tui.closed).exitCode, tui.output()).toBe(0);
      } };
    }
    function launch(sessionFlags = ["--session", id], extra: NodeJS.ProcessEnv = {}) {
      return open(["-C", cwd, "--agent-dir", profile, "--tools", "read", "--no-mcp", "--no-approve", ...sessionFlags], base, {
        HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin", PI_OFFLINE: "1",
        DSCODE_PERMISSION: "ask", DSCODE_SANDBOX: "read-only", ...extra,
      });
    }

    it("replays the signed argv after SIGHUP with a fresh environment; /quit clears it", async () => {
      const first = await launch();
      const command = expectResumeCommand(await first.last("resume"), { cwd, profile, sessions }, id);
      process.kill(command.pid, "SIGHUP");
      expect((await first.closed).exitCode, first.output()).toBe(0);
      expect(first.reports().at(-1)?.kind).toBe("resume");

      // Map the reported dscode executable to this build, not a global installation.
      const home = path.join(root, "fresh home");
      await fs.mkdir(home);
      const second = await open(command.argv.slice(1), command.cwd!, { HOME: home, TMPDIR: root, PATH: "/usr/bin:/bin" }, "fresh-token");
      const replay = expectResumeCommand(await second.last("resume"), { cwd, profile, sessions }, id);
      expect(replay.argv).toEqual(command.argv);
      second.send("/permissions");
      await vi.waitFor(() => expect(stripVTControlCharacters(second.output())).toContain("network: blocked"));
      expect(stripVTControlCharacters(second.output())).toContain("sandbox: read-only");
      await second.quit();
      expect(second.reports().at(-1)).toMatchObject({ kind: "clear", pid: replay.pid });
    }, 20_000);

    it("refreshes on permission change and clears on replacement by an empty session", async () => {
      const tui = await launch(["--session", id], { DSCODE_PERMISSION: "auto" });
      await tui.last("resume");
      tui.send("/permissions ask");
      await vi.waitFor(() => {
        const report = tui.reports().at(-1);
        expect(report?.kind === "resume" && report.argv[report.argv.indexOf("--permission") + 1]).toBe("ask");
      });
      tui.send("/new");
      await tui.last("clear");
      await tui.quit();
      expect(tui.reports().at(-1)?.kind).toBe("clear");
    }, 15_000);

    it("reports restored access to the terminal even without launch overrides", async () => {
      const first = await launch(["--session", id, "--permission", "full", "--sandbox", "danger-full-access", "--network"]);
      await first.quit();
      const second = await open(["-C", cwd, "--agent-dir", profile, "--session", id, "--no-mcp", "--no-approve"],
        base, { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin", PI_OFFLINE: "1" });
      const report = await second.last("resume");
      if (report.kind !== "resume") throw new Error("Missing resume command");
      expect(report.argv[report.argv.indexOf("--permission") + 1]).toBe("full");
      expect(report.argv[report.argv.indexOf("--sandbox") + 1]).toBe("danger-full-access");
      expect(report.argv).toContain("--network");
      await second.quit();
    }, 15_000);

    it("uses the absolute path for an external transcript", async () => {
      const external = path.join(base, "external.jsonl");
      await fs.rename(file, external);
      const tui = await launch(["--session", external]);
      expectResumeCommand(await tui.last("resume"), { cwd, profile, sessions }, external);
      await tui.quit();
    });

    it.each(["--no-tools", "--tools="])("preserves the distinction between a tool ban and an empty selection (%s)", async flag => {
      const tui = await launch(["--session", id, flag]);
      const report = await tui.last("resume");
      expect(report.kind === "resume" && report.argv).toContain(flag);
      await tui.quit();
    });

    it("registers the fork rather than its parent and re-reports it on SIGCONT", async () => {
      const tui = await launch(["--fork", id, "--session-id", "fork-target"]);
      const command = expectResumeCommand(await tui.last("resume"), { cwd, profile, sessions }, "fork-target");
      expect(command.argv).not.toContain("--fork");
      const count = tui.reports().length;
      process.kill(command.pid, "SIGCONT");
      await vi.waitFor(() => expect(tui.reports().length).toBeGreaterThan(count));
      expect(tui.reports().at(-1)).toMatchObject({ kind: "resume", argv: command.argv });
      await tui.quit();
    });

    it("registers after the first persisted response without replaying the prompt", async () => {
      server = http.createServer((request, response) => {
        request.resume();
        respondOnce(response, { id: "msg_persist", type: "message", status: "completed", role: "assistant",
          content: [{ type: "output_text", text: "local reply", annotations: [] }] });
      });
      const { port } = await listen(server);
      await fs.writeFile(path.join(profile, "config.json"), JSON.stringify({
        cli_auth_credentials_store: "file", deepseek: { baseUrl: `http://127.0.0.1:${port}` },
      }));
      const tui = await launch([]);
      expect(tui.reports()).toEqual([]);
      tui.send("private test prompt");
      const report = await tui.last("resume");
      expect(report.kind === "resume" && report.argv.join(" ")).not.toContain("private test prompt");
      await tui.quit();
      expect(tui.reports().at(-1)?.kind).toBe("clear");
    }, 15_000);

    it.each([
      ["in-memory session", ["--no-session"], {}],
      ["inline system prompt", ["--session", id, "--system-prompt", "private instructions"], {}],
      ["custom sandbox image", ["--session", id], { DSCODE_SANDBOX_IMAGE: "fixture" }],
      ["environment API key", ["--session", id], { DEEPSEEK_API_KEY: "test-only-key" }],
    ] as const)("stays silent for %s", async (_reason, flags, env) => {
      const tui = await launch([...flags], env);
      await tui.quit();
      expect(tui.output()).not.toContain("\u001b]7577;");
    });
  });

  it.each(["src/cli.ts", "dist/bundle/cli.js"])("filters inherited but preserves configured model keys in Pi MCP CLI (%s)", async (entry) => {
    const probe = path.resolve("test/fixtures/mcp-credential-probe.mjs");
    const configuredKey = "explicit-server-key";
    await fs.writeFile(path.join(root, "mcp.json"), JSON.stringify({ mcpServers: {
      inherited: { command: process.execPath, args: [probe] },
      configured: { command: process.execPath, args: [probe, configuredKey], env: { DEEPSEEK_API_KEY: configuredKey } },
    } }));

    const result = await spawnCapture(process.execPath, [path.resolve(entry), "mcp", "list", "--json"], {
      PATH: process.env.PATH, HOME: root, DSCODE_HOME: root, PI_OFFLINE: "1", DEEPSEEK_API_KEY: "inherited-test-key", OSC7577_TOKEN: "must-not-reach-mcp",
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

  it.skipIf(process.platform === "win32").each(["file", "keyring"])("masks the API key and applies DSCode defaults after /login (%s)", async (mode) => {
    const key = "test-login-secret-not-for-display";
    const keyringPath = path.join(root, "mock-keyring.json");
    const authPath = path.join(root, "auth.json");
    const start = () => spawnTui(process.execPath, ["--import", path.resolve("test/fixtures/keyring-preload.mjs"),
      path.resolve("dist/bundle/cli.js"), "--no-mcp", "--no-session", "--no-approve",
    ], root, { ...isolatedRuntimeEnvironment(root, root), DSCODE_HOME: root, DSCODE_CREDENTIALS_STORE: mode,
      DSCODE_TEST_KEYRING_FILE: keyringPath, PI_OFFLINE: "1", TERM: "xterm-256color" });
    const tui = start();
    const send = (text: string) => tui.child.stdin.write(`${JSON.stringify({ text })}\n`);
    const screen = () => stripVTControlCharacters(tui.output());
    const wait = (text: string) => vi.waitFor(() => expect(screen()).toContain(text), { timeout: 5_000 });
    try {
      await wait("No models available");
      send("/login\r");
      await wait("Select a model provider");
      send("\r"); // DeepSeek is the first provider.
      await wait("Enter DeepSeek API key");
      const beforeTyping = tui.output().length;
      send(key);
      await vi.waitFor(() => {
        const typed = stripVTControlCharacters(tui.output().slice(beforeTyping));
        expect(typed.includes(key) || /•{8,}/u.test(typed), "API key input was not rendered").toBe(true);
      }, { timeout: 3_000 });
      expect(screen()).not.toContain(key);
      send("\r");
      await wait("Saved API key for DeepSeek");
      send("/status\r");
      await wait("DSCode status");
      expect(screen().split("DSCode status").at(-1)).toContain("deepseek/deepseek-flash · max");
      expect(JSON.parse(await fs.readFile(path.join(root, "settings.json"), "utf8"))).toMatchObject({
        defaultProvider: "deepseek", defaultModel: "deepseek-flash",
      });
      if (mode === "file") {
        expect(JSON.parse(await fs.readFile(authPath, "utf8"))).toMatchObject({ deepseek: { type: "api_key", key } });
      } else {
        expect(JSON.parse(await fs.readFile(keyringPath, "utf8"))).toMatchObject({ type: "api_key", key });
        await expect(fs.stat(authPath)).rejects.toMatchObject({ code: "ENOENT" });
      }
      send("/quit\r");
      expect((await tui.closed).exitCode).toBe(0);
    } finally {
      tui.child.stdin.end();
      await tui.closed;
    }
    expect(screen()).not.toContain(key);

    const restarted = start();
    try {
      await vi.waitFor(() => expect(stripVTControlCharacters(restarted.output())).toContain("DeepSeek Flash · max effort"), { timeout: 5_000 });
      restarted.child.stdin.write(`${JSON.stringify({ text: "/quit\r" })}\n`);
      expect((await restarted.closed).exitCode).toBe(0);
    } finally {
      restarted.child.stdin.end();
      await restarted.closed;
    }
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
      expect(payload?.input[0]).toMatchObject({ role: "system", content: expect.stringContaining("discover web_search, web_image_search and web_fetch on demand") });
      expect(payload?.input[0].content).toContain("Commands execute locally on the host (shell: ");
      expect(payload?.input[0].content).not.toContain("this is the DSCode OS sandbox");
    }
    if (!noTools) {
      expect(payload?.tools.find((tool: { name: string }) => tool.name === "apply_patch"))
        .toMatchObject({ type: "function", parameters: { properties: { input: { type: "string" } } } });
    }
  }, 15_000);

  it.skipIf(process.platform === "win32").each(["", "--continue", "-c"])("uses the new profile's default model at startup (%j) without pinning it on /resume", async (flag) => {
    const cwd = await fs.realpath(root);
    const sessions = path.join(root, "sessions");
    await fs.mkdir(sessions);
    const timestamp = new Date().toISOString();
    const entries = [{ type: "session", version: 3, id: "history", timestamp, cwd },
      { type: "model_change", id: "01", parentId: null, timestamp, provider: "deepseek", modelId: "deepseek-v4-pro" },
      { type: "thinking_level_change", id: "02", parentId: "01", timestamp, thinkingLevel: "low" },
      { type: "message", id: "03", parentId: "02", timestamp, message: { role: "user", content: "previous conversation", timestamp: Date.now() } }];
    const tui = spawnTui(process.execPath, [path.resolve("src/cli.ts"), "--no-mcp", "--no-approve", ...(flag ? [flag] : [])], cwd, {
      ...isolatedRuntimeEnvironment(root, root), DSCODE_HOME: root, DSCODE_CREDENTIALS_STORE: "file",
      DEEPSEEK_API_KEY: "test-only-key", PI_OFFLINE: "1", TERM: "xterm-256color",
    });
    const send = (text: string) => tui.child.stdin.write(JSON.stringify({ text }) + "\n");
    const wait = (text: string) => vi.waitFor(() => expect(stripVTControlCharacters(tui.output())).toContain(text), { timeout: 5000 });
    try {
      await wait("DeepSeek Flash · max effort");
      // Make a session available to /resume only after the empty workspace has started.
      await fs.writeFile(path.join(sessions, "history.jsonl"), entries.map(e => JSON.stringify(e)).join("\n") + "\n");
      send("/resume\r");
      await wait("› previous conversation");
      send("\r");
      await wait("Resumed session");
      send("/status\r");
      await wait("deepseek/deepseek-v4-pro · low");
      send("/quit\r");
      expect((await tui.closed).exitCode).toBe(0);
    } finally { tui.child.stdin.end(); await tui.closed; }
  }, 20_000);

  it.each([
    { flag: "--continue", defaults: {}, initialModel: "deepseek-flash" },
    { flag: "-c", defaults: { defaultProvider: "deepseek", defaultModel: "deepseek-v4-pro" }, initialModel: "deepseek-v4-pro" },
  ])("uses the startup default without history, then restores the saved selection with $flag", async ({ flag, defaults, initialModel }) => {
    const selections: unknown[] = [];
    server = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const { model, reasoning } = JSON.parse(Buffer.concat(chunks).toString());
      selections.push([model, reasoning?.effort]);
      respondOnce(response, { id: "msg_continue", type: "message", status: "completed", role: "assistant",
        content: [{ type: "output_text", text: "Done", annotations: [], logprobs: [] }] });
    });
    const { port } = await listen(server);
    await fs.writeFile(path.join(root, "config.json"), JSON.stringify({ cli_auth_credentials_store: "file" }));
    const settingsPath = path.join(root, "settings.json");
    await fs.writeFile(settingsPath, JSON.stringify({ cacheWarming: "off", ...defaults }));
    const otherWorkspace = path.join(root, "other-workspace");
    await fs.mkdir(otherWorkspace);
    for (const flags of [[flag], ["-c", "--model", "deepseek-flash", "--effort", "low"],
      ["--continue"], ["-c", "--effort", "high"], [flag, "-C", otherWorkspace]]) {
      const result = await spawnCapture(process.execPath, ["src/cli.ts", "-C", root, "--base-url", `http://127.0.0.1:${port}`,
        "--no-tools", "--no-mcp", "--no-extensions", "--no-approve", ...flags, "-p", "Check selection"], {
        PATH: process.env.PATH, HOME: root, DSCODE_HOME: root, DEEPSEEK_API_KEY: "test-only-key", PI_OFFLINE: "1",
      });
      expect(result.exitCode, result.stderr).toBe(0);
      if (selections.length === 1) {
        const { defaultProvider, defaultModel } = JSON.parse(await fs.readFile(settingsPath, "utf8"));
        expect({ defaultProvider, defaultModel }).toEqual({ defaultProvider: "deepseek", defaultModel: initialModel });
      }
      if (flags.includes("--model")) {
        // The next process has no credentials for its profile default. Only the session's
        // provider should need credentials when neither model nor provider is overridden.
        await fs.writeFile(settingsPath, JSON.stringify({ cacheWarming: "off",
          defaultProvider: "anthropic", defaultModel: "claude-opus-5-5", defaultThinkingLevel: "max" }));
      }
    }
    expect(selections).toEqual([[initialModel, "max"], ["deepseek-flash", "low"],
      ["deepseek-flash", "low"], ["deepseek-flash", "high"], ["deepseek-v4-pro", "max"]]);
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

type Osc7577Report =
  | { kind: "resume"; argv: string[]; cwd?: string; pid: number; time: number }
  | { kind: "clear"; pid: number; time: number };

interface ResumeCommandFixture {
  cwd: string;
  profile: string;
  sessions: string;
}

/** Assert that a report carries the command a terminal can replay for this workspace and session. */
function expectResumeCommand(
  report: Osc7577Report | undefined,
  fixture: ResumeCommandFixture,
  session: string,
): Extract<Osc7577Report, { kind: "resume" }> {
  expect(report?.kind).toBe("resume");
  if (report?.kind !== "resume") throw new Error("Missing OSC 7577 resume command");
  expect(report.argv[0]).toBe("dscode");
  expect(report.cwd).toBe(fixture.cwd);
  const value = (flag: string): string | undefined => {
    const index = report.argv.indexOf(flag);
    return index === -1 ? undefined : report.argv[index + 1];
  };
  expect(value("--agent-dir")).toBe(fixture.profile);
  expect(path.isAbsolute(value("--agent-dir") ?? "")).toBe(true);
  expect(value("--session-dir")).toBe(fixture.sessions);
  expect(path.isAbsolute(value("--session-dir") ?? "")).toBe(true);
  expect(value("--session")).toBe(session);
  expect(value("--permission")).toBe("ask");
  expect(value("--sandbox")).toBe("read-only");
  expect(value("--tools")).toBe("read");
  expect(report.argv).toContain("--no-mcp");
  return report;
}

/** Decode OSC 7577 reports the way a terminal does: verify the token mac, pid and clock. */
function decodeOsc7577(output: string, token: string): Osc7577Report[] {
  const reports: Osc7577Report[] = [];
  const pattern = /\u001b\]7577;([^\u001b]*):mac=([0-9a-f]{64})\u001b\\/g;
  for (const match of output.matchAll(pattern)) {
    const body = match[1]!;
    const mac = match[2]!;
    expect(createHash("sha256").update(`${body}:${token}`, "utf8").digest("hex")).toBe(mac);
    const pid = Number(/(?:^|:)pid=(\d+)/.exec(body)?.[1]);
    const time = Number(/(?:^|:)time=(\d+)/.exec(body)?.[1]);
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    expect(Number.isInteger(time)).toBe(true);
    expect(Math.abs(time - Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(120);
    if (/(?:^|:)clear=1(?:$|:)/.test(body)) {
      reports.push({ kind: "clear", pid, time });
      continue;
    }
    const encodedArgv = /(?:^|:)argv=([^:]*)/.exec(body)?.[1];
    expect(encodedArgv).toBeDefined();
    const argv = (encodedArgv ?? "").split(",")
      .map((value) => Buffer.from(value, "base64").toString("utf8"));
    const encodedCwd = /(?:^|:)cwd=([^:]*)/.exec(body)?.[1];
    reports.push({
      kind: "resume",
      argv,
      ...(encodedCwd === undefined ? {} : { cwd: Buffer.from(encodedCwd, "base64").toString("utf8") }),
      pid,
      time,
    });
  }
  return reports;
}

function spawnTui(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const terminal = ptyInvocation(command, args);
  const child = spawn(terminal.command, terminal.args, { cwd, env });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  child.on("error", (error) => { output += error.message; });
  child.stdin.on("error", () => {});
  const closed = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (exitCode, signal) => resolve({ exitCode, signal }));
  });
  return { child, output: () => output, closed };
}

function spawnProgramStatusTui(root: string, args: string[]) {
  const tui = spawnTui(process.execPath, [path.resolve("src/cli.ts"), "-C", root, "--no-session", ...args], root, {
    ...isolatedRuntimeEnvironment(root, root), DSCODE_HOME: root,
    DSCODE_CREDENTIALS_STORE: "file", DEEPSEEK_API_KEY: "test-only-key",
    PI_OFFLINE: "1", PI_PROGRAM_STATUS: "1", TERM: "xterm-256color",
  });
  const status = () => {
    const body = [...tui.output().matchAll(/\x1b\]7501;([^\x1b]*)\x1b\\/g)].at(-1)?.[1];
    if (!body) return undefined;
    const { state, kind, msg } = Object.fromEntries(body.split(":").map((pair) => pair.split(/=(.*)/s, 2)));
    return { state, kind, message: msg === undefined ? undefined : Buffer.from(msg, "base64").toString("utf8") };
  };
  return {
    ...tui,
    send: (text: string) => tui.child.stdin.write(JSON.stringify({ text }) + "\n"),
    waitForState: (state: string) => vi.waitFor(() => expect(status()?.state).toBe(state), { timeout: 5_000 }),
    waitForDialog: (title: string | RegExp, kind: "permission" | "question") => vi.waitFor(() => {
      expect(status()).toMatchObject({ state: "blocked", kind, message: typeof title === "string" ? title : expect.stringMatching(title) });
    }, { timeout: 5_000 }),
  };
}

async function waitForTui(output: () => string): Promise<void> {
  await vi.waitFor(() => {
    expect(stripVTControlCharacters(output())).toContain("DSCode v");
  }, { timeout: 5_000 });
}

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
