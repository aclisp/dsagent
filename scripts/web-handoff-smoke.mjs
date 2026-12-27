import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath } from "node:url";
import { ptyInvocation, isolatedRuntimeEnvironment, terminatePty } from "./pty.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function removeHandoffFixture(root) {
  // Windows can retain directory handles briefly after the PTY has closed.
  // Bound the retry window; a persistent lock must still fail acceptance.
  await rm(root, { recursive: true, force: true, maxRetries: process.platform === "win32" ? 10 : 0, retryDelay: 100 });
}

export function webListenerClosed(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.setTimeout(1000, () => socket.destroy(new Error(`Timed out connecting to Web listener on port ${port}`)));
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", error => {
      if (error.code === "ECONNREFUSED") resolve(true);
      else reject(error);
    });
  });
}

/** Offline acceptance of the actual TUI commands and the browser HTTP contract. */
export async function verifyWebHandoff({ executable = process.execPath, args = [path.join(repo, "dist/bundle/cli.js")], parentDirectory = os.tmpdir(), denyReadPaths = [], restrictPath = false } = {}) {
  const root = realpathSync(await mkdtemp(path.join(parentDirectory, "dscode-web-handoff-")));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  await mkdir(home);
  await mkdir(workspace);
  await mkdir(path.join(workspace, ".dscode"));
  await writeFile(path.join(workspace, ".dscode/schedules.yaml"), "version: 1\ntasks: []\n");
  await writeFile(path.join(home, "settings.json"), JSON.stringify({ cacheWarming: "off" }));
  const wechatDirectory = path.join(home, "channels/wechat");
  await mkdir(wechatDirectory, { recursive: true });
  await writeFile(path.join(wechatDirectory, "credentials.json"), JSON.stringify({
    accountId: "offline-wechat", ownerId: "offline-owner", token: "offline-wechat-token",
    baseUrl: "https://127.0.0.1:1", savedAt: new Date().toISOString(),
  }), { mode: 0o600 });
  const requests = [];
  const wecomFrames = [];
  const wecomRequire = createRequire(path.join(repo, "packages/wecom/package.json"));
  const sdkRequire = createRequire(wecomRequire.resolve("@wecom/aibot-node-sdk"));
  const { WebSocketServer } = sdkRequire("ws");
  const im = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise(resolve => im.once("listening", resolve));
  const authenticated = new Set();
  im.on("connection", socket => {
    socket.on("close", () => authenticated.delete(socket));
    socket.on("message", bytes => {
      const frame = JSON.parse(bytes.toString()); wecomFrames.push(frame);
      if (frame.cmd === "aibot_subscribe") authenticated.add(socket);
      socket.send(JSON.stringify({ headers: frame.headers, errcode: 0, errmsg: "ok" }));
    });
  });
  const artifactCommands = [
    ["ARTIFACT_PREVIEW_FIXTURE", "dscode-artifact preview public-example index.html"],
    ["这份草稿可以发了", "dscode-artifact publish"],
    ["ARTIFACT_SECOND_PREVIEW", "dscode-artifact preview public-example index.html"],
    ["ARTIFACT_SCHEDULED_PUBLISH", "dscode-artifact publish"],
    ["TUI_SCHEDULED_APPROVAL_FIXTURE", "printf scheduled-approval-fixture"],
  ];
  const rotationTurn = Promise.withResolvers();
  const provider = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    const current = requests.at(-1);
    const lastUser = JSON.stringify(current.input.filter(item => item.role === "user").at(-1));
    if (lastUser.includes("IM_CREATE_SCHEDULE_FIXTURE")) {
      await writeFile(path.join(workspace, ".dscode/schedules.yaml"), `version: 1\ntasks:\n  - id: handoff-source\n    enabled: true\n    type: once\n    at: "${new Date(Date.now() + 1500).toISOString()}"\n    delivery: source\n    prompt: IM_SCHEDULED_FIXTURE\n`);
    }
    const readSkill = lastUser.includes("SKILL_READ_FIXTURE") && !current.input.some(item => item.type === "function_call_output" && item.call_id === "call_skill_probe");
    const artifactIndex = artifactCommands.findIndex(([prompt]) => lastUser.includes(prompt));
    const callId = `call_artifact_${artifactIndex}`;
    const runArtifact = artifactIndex >= 0 && !current.input.some(item => item.type === "function_call_output" && item.call_id === callId);
    let skillPath;
    if (readSkill) {
      const strings = value => typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
      const match = strings(current).join("\n").match(/<name>scheduled-tasks<\/name>[\s\S]*?<location>([^<]+)<\/location>/);
      if (!match) { response.writeHead(500); response.end("Missing task skill metadata"); return; }
      const entities = { amp: "&", apos: "'", quot: '"', lt: "<", gt: ">" };
      skillPath = match[1].replace(/&(amp|apos|quot|lt|gt);/g, (_all, name) => entities[name]);
    }
    const text = `handoff reply ${requests.length}`;
    const message = readSkill
      ? { id: "fc_skill_probe", call_id: "call_skill_probe", type: "function_call", status: "completed", name: "read", arguments: JSON.stringify({ path: skillPath }) }
      : runArtifact
      ? { id: `fc_artifact_${artifactIndex}`, call_id: callId, type: "function_call", status: "completed", name: "exec_command", arguments: JSON.stringify({ cmd: artifactCommands[artifactIndex][1] }) }
      : { id: "msg_handoff", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [], logprobs: [] }] };
    const events = [
      { type: "response.created", response: { id: "resp_handoff", status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
      { type: "response.output_text.delta", item_id: message.id, output_index: 0, content_index: 0, delta: text, logprobs: [] },
      { type: "response.output_item.done", output_index: 0, item: message },
      { type: "response.completed", response: { id: "resp_handoff", status: "completed", output: [message], usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 13 } } },
    ];
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (lastUser.includes("WEB_ROTATE_ACTIVE_FIXTURE")) {
      response.flushHeaders();
      await rotationTurn.promise;
    }
    for (const event of events) {
      if (message.type === "function_call" && event.type === "response.output_text.delta") continue;
      response.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    response.end();
  });
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  const reserve = http.createServer();
  await new Promise(resolve => reserve.listen(0, "127.0.0.1", resolve));
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  let output = "", stderr = "", exitCode;
  let child, verificationError;
  const waitFor = async (predicate, description, timeout = process.platform === "win32" ? 30_000 : 12_000) => {
    const deadline = Date.now() + timeout;
    while (!await predicate()) {
      if (exitCode !== undefined) throw new Error(`TUI exited (${exitCode}) while waiting for ${description}: ${stderr}\n${output.slice(-12000)}`);
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}: ${stderr}\n${output.slice(-16000)}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const send = text => child.stdin.write(`${JSON.stringify({ text })}\n`);
  const command = async (text, expected) => {
    const start = output.length;
    send(`${text}\r`);
    if (expected) await waitFor(() => output.slice(start).includes(expected), expected);
  };
  const takeBack = async () => {
    await command("/tui", "Conversation resumed in the TUI.");
    // A closing Web server can still answer HTTP while it releases the listener.
    await waitFor(() => webListenerClosed(port), "Web listener to close after /tui");
  };
  // The terminal can redraw an earlier startup notice, so prove readiness over HTTP.
  // A restarting listener refuses connections, then answers 503 server_starting
  // until admission opens.
  const webResponse = async (url, description) => {
    let response;
    await waitFor(async () => {
      try {
        response = await fetch(url);
      } catch (error) {
        if (!["ECONNREFUSED", "ECONNRESET"].includes(error.cause?.code)) throw error;
        return false;
      }
      if (response.status !== 503) return true;
      assert.equal((await response.json()).error, "server_starting", `${description} must only wait for startup`);
      return false;
    }, description);
    return response;
  };
  // Ctrl+C closes the open argument menu. The PTY bridge can hand that byte and the
  // following command to the TUI in one read, which the editor then drops, so keep
  // cancelling until the TUI demonstrably runs a command after clearing the line.
  const cancelInput = async () => {
    for (let attempt = 1; ; attempt++) {
      const start = output.length;
      send("\x03");
      await new Promise(resolve => setTimeout(resolve, 100));
      send("/web status\r");
      try {
        await waitFor(() => output.slice(start).includes("Web is stopped."), "editor reset after Ctrl+C", 4_000);
        return;
      } catch (error) {
        if (attempt === 3) throw error;
      }
    }
  };
  try {
    const globalPort = provider.address().port;
    const localWorkspace = realpathSync(workspace);
    const legacyWorkspaceId = "a".repeat(32);
    await writeFile(path.join(home, "config.json"), JSON.stringify({ cli_auth_credentials_store: "file", sentinel: "preserve",
      web: { port: globalPort, workspaceIds: { [localWorkspace]: legacyWorkspaceId } } }));
    const tuiArgs = [...args, "--provider", "deepseek", "--model", "deepseek-flash", "--thinking", "low", "--permission", "auto", "--sandbox", "read-only", "--network", "--no-mcp", "--base-url", `http://127.0.0.1:${provider.address().port}`];
    let program = executable;
    let programArgs = tuiArgs;
    if (denyReadPaths.length && process.platform === "darwin") {
      const policy = `(version 1)(allow default)(deny file-read* ${denyReadPaths.map(dir => `(subpath ${JSON.stringify(dir)})`).join(" ")})(deny file-write* (require-not (require-any (subpath ${JSON.stringify(root)}) (literal "/dev/null") (literal "/dev/tty"))))`;
      program = "/usr/bin/sandbox-exec";
      programArgs = ["-p", policy, executable, ...tuiArgs];
    }
    const terminal = ptyInvocation(program, programArgs);
    child = spawn(terminal.command, terminal.args, {
      cwd: workspace,
      env: { ...isolatedRuntimeEnvironment(home, root, restrictPath),
        DSCODE_HOME: home, DSCODE_SESSIONS_DIR: path.join(home, "sessions"), DSCODE_CREDENTIALS_STORE: "file",
        DEEPSEEK_API_KEY: "offline-fixture", PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1",
        NO_PROXY: "127.0.0.1,localhost", TERM: "xterm-256color", TMPDIR: root,
        IM_WECOM_BOT_ID: "offline-bot", IM_WECOM_SECRET: "offline-secret", IM_WECOM_BOT_NAME: "Offline Bot",
        IM_WECOM_WS_URL: `ws://127.0.0.1:${im.address().port}`,
      }, stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdout.on("data", chunk => { output += stripVTControlCharacters(chunk.toString()); });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const finished = new Promise(resolve => child.once("close", code => { exitCode = code; resolve(code); }));
    child.once("error", error => { stderr += error.message; });
    await waitFor(() => output.includes("Trust this DSCode project?"), "project trust for a schedule-only workspace");
    send("\r");
    await waitFor(async () => {
      try { return JSON.parse(await readFile(path.join(workspace, ".dscode/schedules.status.json"), "utf8")).operational; }
      catch (error) { if (error.code === "ENOENT") return false; throw error; }
    }, "trusted TUI scheduler readiness");
    await waitFor(() => output.includes("DeepSeek Flash"), "TUI readiness");
    await command("/effort high", "Thinking effort: high");
    await command("/permissions ask", "Permission mode: ask");
    await command("/model deepseek/deepseek-v4-pro", "DeepSeek V4 Pro");
    await command("TUI_BEFORE_HANDOFF", "handoff reply 1");
    await command("/name Handoff & Review", "Session name set: Handoff & Review");
    assert.equal(requests[0].model, "deepseek-v4-pro");
    assert.match(JSON.stringify(requests[0]), /<name>scheduled-tasks<\/name>/);
    assert.doesNotMatch(JSON.stringify(requests[0]), /Manage the current workspace's/);
    const completionStart = output.length;
    send("/web");
    await waitFor(() => output.slice(completionStart).includes("Space shows options"), "Web command hint");
    send(" ");
    await waitFor(() => /--host[\s\S]*--port[\s\S]*--url/.test(output.slice(completionStart)), "Web argument menu");
    send("\t");
    await waitFor(() => output.slice(completionStart).includes("/web --host "), "Web host completion");
    const valueMenuStart = output.length;
    send("1");
    await waitFor(() => output.slice(valueMenuStart).includes("Built-in default"), "Web host built-in value");
    const wildcardMenuStart = output.length;
    send("\x7f0.0.0.0 -");
    await waitFor(() => output.slice(wildcardMenuStart).includes("Required for wildcard host"), "Web wildcard origin hint");
    await cancelInput();
    const failedStart = output.length;
    send(`/web --port ${globalPort}\r`);
    await waitFor(() => output.slice(failedStart).toLowerCase().includes("in use"), "occupied-port rollback");
    await command("/web status", "Web is stopped.");
    assert.equal(wecomFrames.length, 0, "a failed startup never activates IM transport");
    await command(`/web --port ${port}`, "Run /tui when you return.");
    await command("/web status", "Scheduler: running");
    assert.ok((await readdir(wechatDirectory)).some(name => name.endsWith(".sqlite")), "WeChat local state initializes in the distributable");
    const origin = `http://127.0.0.1:${port}`;
    const privateUrl = output.match(new RegExp(`${origin}/chat/[A-Za-z0-9_-]+`))?.[0];
    assert.ok(privateUrl, "private URL is shown in TUI");
    let linkId = new URL(privateUrl).pathname.split("/").at(-1);
    assert.equal(linkId, legacyWorkspaceId, "migration preserves the existing private URL credential");
    const debugUrl = `${origin}/debug/${linkId}`;
    const chatPage = await fetch(privateUrl);
    assert.equal(chatPage.status, 200);
    const chatHtml = await chatPage.text();
    assert.match(chatHtml, /<title>与 Handoff &amp; Review 私聊<\/title>/);
    const workspaceId = chatHtml.match(/name="dscode-workspace-key" content="([^"]+)"/)?.[1];
    assert.ok(workspaceId && workspaceId !== linkId, "the internal workspace key is not the browser credential");
    const webFetch = (route, options = {}, credential = linkId) => fetch(`${origin}${route}`, {
      ...options, headers: { ...options.headers, "x-dscode-web-key": credential },
    });
    const debugPage = await fetch(debugUrl);
    assert.equal(debugPage.status, 200);
    const debugHtml = await debugPage.text();
    assert.match(debugHtml, /<title>Handoff &amp; Review — Debug<\/title>/);
    assert.match(debugHtml, /<h1>Handoff &amp; Review<\/h1>/);
    for (const asset of ["chat-theme.js", "chat.js", "chat-history.js", "chat.css", "marked.esm.js", "favicon.png", "web-client.js"].map(name => `${origin}/${name}`)) {
      const response = await fetch(asset);
      assert.equal(response.status, 200, asset);
      assert.ok((await response.arrayBuffer()).byteLength > 0, asset);
    }
    const listing = await (await webFetch(`/v1/sessions?workspaceId=${workspaceId}`)).json();
    let id = listing.sessions[0].session.id;
    const history = () => webFetch(`/v1/sessions/${id}/messages`).then(response => response.json());
    assert.match(JSON.stringify(await history()), /TUI_BEFORE_HANDOFF/);
    const turn = async message => {
      const response = await webFetch(`/v1/sessions/${id}/turns`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message, clientId: "phone" }) });
      assert.equal(response.status, 202, await response.text());
      const deadline = Date.now() + 8000;
      while ((await (await webFetch(`/v1/sessions/${id}`)).json()).status !== "idle") {
        if (Date.now() > deadline) throw new Error("Web turn did not settle");
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    };
    await turn("/effort low");
    await turn("/permissions auto");
    await turn("WEB_CONTINUED");
    assert.equal(requests[1].model, "deepseek-v4-pro");
    assert.match(JSON.stringify(requests[1].input), /TUI_BEFORE_HANDOFF/);
    assert.equal(requests[1].reasoning.effort, "low");
    assert.match(JSON.stringify(requests[1]), /<name>scheduled-tasks<\/name>/);
    assert.match(JSON.stringify(requests[1]), /<name>publish-artifact<\/name>/);
    assert.doesNotMatch(JSON.stringify(requests[1]), /Manage the current workspace's/);
    await command("/effort max", "Thinking effort: max");
    // /reload must retain Web's branch even after the old TUI appended settings
    // to its stale branch. This reproduces the two-runtime last-written hazard.
    assert.equal((await webFetch(`/v1/sessions/${id}`, { method: "DELETE" })).status, 204);
    const reloaded = await webFetch("/v1/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId, resumeSessionId: id }) });
    assert.equal(reloaded.status, 201, await reloaded.text());
    assert.match(JSON.stringify(await history()), /WEB_CONTINUED/);
    await takeBack();
    await command("/permissions", "permission: ask");
    await command("TUI_AFTER_HANDOFF", "handoff reply 3");
    assert.equal(requests[2].model, "deepseek-v4-pro");
    assert.equal(requests[2].reasoning.effort, "max");
    assert.match(JSON.stringify(requests[2].input), /WEB_CONTINUED/);
    await command("/web");
    assert.equal((await webResponse(privateUrl, "restarted Web serving the saved browser URL")).status, 200,
      "the saved browser URL works after restarting Web");
    const allUrls = output.match(new RegExp(`${origin}/chat/[A-Za-z0-9_-]+`, "g"));
    const nextUrl = allUrls.at(-1);
    assert.equal(nextUrl, privateUrl, "the workspace URL survives repeated handoffs");
    const current = await (await webFetch(`/v1/sessions?workspaceId=${workspaceId}`)).json();
    id = current.sessions[0].session.id;
    assert.equal((await webFetch(`/v1/sessions/${id}`, { method: "DELETE" })).status, 204);
    const cleared = await (await webFetch("/v1/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId }) })).json();
    assert.notEqual(cleared.id, id);
    id = cleared.id;
    assert.deepEqual((await history()).messages, []);
    await takeBack();
    await command("/name", "Session name: Handoff & Review");
    await command("TUI_AFTER_CLEAR", "handoff reply 4");
    assert.doesNotMatch(JSON.stringify(requests[3].input), /WEB_CONTINUED|TUI_BEFORE_HANDOFF/);
    assert.equal(requests[3].reasoning.effort, "max");
    const scheduleDirectory = path.join(workspace, ".dscode");
    const firstScheduled = requests.length;
    await writeFile(path.join(scheduleDirectory, "schedules.yaml"), `version: 1\ntasks:\n  - id: tui-scheduled\n    enabled: true\n    type: once\n    at: "${new Date(Date.now() + 1500).toISOString()}"\n    delivery: session\n    prompt: TUI_SCHEDULED_APPROVAL_FIXTURE\n`);
    await waitFor(async () => {
      const state = JSON.parse(await readFile(path.join(scheduleDirectory, "schedules.status.json"), "utf8"));
      const run = state.tasks.find(task => task.id === "tui-scheduled")?.lastRun;
      return run?.status === "completed" && run.warnings?.some(warning => warning.includes("Allow exec_command?"));
    }, "TUI scheduled turn completing without interactive approval");
    assert.equal(requests.length, firstScheduled + 2);
    assert.match(JSON.stringify(requests[firstScheduled].input), /TUI_AFTER_CLEAR/);
    assert.match(JSON.stringify(requests.at(-1).input), /Denied by user/);
    const preferences = JSON.parse(await readFile(path.join(home, "config.json"), "utf8"));
    assert.deepEqual(preferences, { cli_auth_credentials_store: "file", sentinel: "preserve",
      web: { port: globalPort, workspaces: { [localWorkspace]: { id: linkId, port } } } });
    await command("/web");
    const restartedChatPage = await webResponse(privateUrl, "restarted Web serving the workspace conversation");
    assert.equal(restartedChatPage.status, 200, "the saved URL also serves a different conversation in the workspace");
    assert.match(await restartedChatPage.text(), /<title>与 Handoff &amp; Review 私聊<\/title>/);
    const restartedDebugPage = await fetch(debugUrl);
    assert.equal(restartedDebugPage.status, 200);
    const restartedDebugHtml = await restartedDebugPage.text();
    assert.match(restartedDebugHtml, /<title>Handoff &amp; Review — Debug<\/title>/);
    assert.match(restartedDebugHtml, /<h1>Handoff &amp; Review<\/h1>/);
    const latest = await (await webFetch(`/v1/sessions?workspaceId=${workspaceId}`)).json();
    id = latest.sessions[0].session.id;
    assert.notEqual(id, cleared.id);
    assert.match(JSON.stringify(await history()), /TUI_AFTER_CLEAR/);
    assert.doesNotMatch(JSON.stringify(await history()), /TUI_BEFORE_HANDOFF|WEB_CONTINUED/);
    const beforeScheduled = requests.length;
    await writeFile(path.join(scheduleDirectory, "schedules.yaml"), `version: 1\ntasks:\n  - id: handoff-scheduled\n    enabled: true\n    type: once\n    at: "${new Date(Date.now() + 1500).toISOString()}"\n    delivery: session\n    prompt: WEB_SCHEDULED_FIXTURE\n`);
    await waitFor(async () => {
      const status = JSON.parse(await readFile(path.join(scheduleDirectory, "schedules.status.json"), "utf8"));
      return status.tasks.find(task => task.id === "handoff-scheduled")?.lastRun?.status === "completed";
    }, "scheduled continuation completion");
    assert.equal(requests.length, beforeScheduled + 1);
    assert.match(JSON.stringify(requests.at(-1).input), /WEB_SCHEDULED_FIXTURE/);
    assert.match(JSON.stringify(requests.at(-1).input), /TUI_AFTER_CLEAR/);
    assert.match(JSON.stringify(await history()), /WEB_SCHEDULED_FIXTURE/);
    await waitFor(() => authenticated.size === 1, "WeCom authentication");
    const beforeIm = requests.length;
    [...authenticated][0].send(JSON.stringify({ cmd: "aibot_msg_callback", headers: { req_id: "offline-input" },
      body: { msgid: "offline-message", aibotid: "offline-bot", msgtype: "text", chattype: "single", from: { userid: "offline-owner" },
        text: { content: "IM_CREATE_SCHEDULE_FIXTURE" } } }));
    await waitFor(() => wecomFrames.some(frame => frame.cmd === "aibot_respond_msg" && frame.body?.markdown?.content?.includes("handoff reply")), "WeCom reply");
    assert.match(JSON.stringify(requests[beforeIm].input), /IM message: direct=conv-/);
    await waitFor(() => wecomFrames.some(frame => frame.cmd === "aibot_send_msg" && frame.body?.chatid === "offline-owner"), "WeCom scheduled source delivery");
    assert.equal(requests.length, beforeIm + 2);
    assert.match(JSON.stringify(requests.at(-1).input), /IM_SCHEDULED_FIXTURE/);
    const beforeRead = requests.length;
    await turn("SKILL_READ_FIXTURE");
    assert.equal(requests.length, beforeRead + 2, "task instructions load through the real read tool on demand");
    assert.doesNotMatch(JSON.stringify(requests[beforeRead]), /Manage the current workspace's/);
    assert.match(JSON.stringify(requests[beforeRead + 1]), /Manage the current workspace's/);
    await mkdir(path.join(workspace, "public-example"));
    const artifactEntry = path.join(workspace, "public-example/index.html");
    const artifactHtml = "<h1>Offline artifact publication</h1>";
    await writeFile(artifactEntry, artifactHtml);
    await turn("/permissions auto");
    await turn("ARTIFACT_PREVIEW_FIXTURE");
    const preview = (await history()).messages.findLast(message => message.artifact?.kind === "preview");
    assert.deepEqual(preview?.artifact.files, ["index.html"]);
    await writeFile(artifactEntry, "<h1>Unpublished edit</h1>");
    const beforeArtifactIm = requests.length;
    [...authenticated][0].send(JSON.stringify({ cmd: "aibot_msg_callback", headers: { req_id: "artifact-confirmation" },
      body: { msgid: "artifact-confirmation", aibotid: "offline-bot", msgtype: "text", chattype: "single", from: { userid: "offline-owner" },
        text: { content: "这份草稿可以发了" } } }));
    let published;
    await waitFor(async () => {
      published = (await history()).messages.findLast(message => message.artifact?.kind === "published");
      return published && (await (await webFetch(`/v1/sessions/${id}`)).json()).status === "idle";
    }, "IM confirmation publishing the Web draft");
    assert.match(JSON.stringify(requests[beforeArtifactIm].input), /IM message: direct=conv-/);
    const artifactUrl = new URL(published.artifact.publication.sharePath, origin);
    assert.equal(await (await fetch(artifactUrl)).text(), artifactHtml);

    await turn("ARTIFACT_SECOND_PREVIEW");
    await writeFile(path.join(scheduleDirectory, "schedules.yaml"), `version: 1\ntasks:\n  - id: artifact-publication\n    enabled: true\n    type: once\n    at: "${new Date(Date.now() + 1500).toISOString()}"\n    delivery: session\n    prompt: ARTIFACT_SCHEDULED_PUBLISH\n`);
    await waitFor(async () => {
      const status = JSON.parse(await readFile(path.join(scheduleDirectory, "schedules.status.json"), "utf8"));
      return status.tasks.find(task => task.id === "artifact-publication")?.lastRun?.status === "completed";
    }, "scheduled artifact publication completion");
    const scheduledPublication = (await history()).messages.findLast(message => message.artifact?.kind === "published");
    assert.ok(scheduledPublication, "scheduled task published the second draft");
    const scheduledUrl = new URL(scheduledPublication.artifact.publication.sharePath, origin);
    assert.notEqual(String(scheduledUrl), String(artifactUrl));
    assert.equal(await (await fetch(scheduledUrl)).text(), "<h1>Unpublished edit</h1>");
    await takeBack();
    await command("/web");
    const restartedShare = await webResponse(artifactUrl, "artifact share after restarting Web");
    assert.equal(restartedShare.status, 200, "share link works after restarting Web");
    assert.equal(await restartedShare.text(), artifactHtml);
    const oldId = linkId;
    const streamDeadline = AbortSignal.timeout(8000);
    const eventUrl = `${origin}/v1/sessions/${id}/events`;
    assert.equal((await webFetch(`/v1/sessions/${id}/events`, { signal: streamDeadline })).status, 404,
      "the event stream requires the query credential even when the header is supplied");
    const oldEvents = await fetch(`${eventUrl}?linkId=${oldId}`, { signal: streamDeadline });
    assert.equal(oldEvents.status, 200);
    const oldReader = oldEvents.body.getReader();
    assert.equal((await webFetch(`/v1/sessions/${id}/turns`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: "WEB_ROTATE_ACTIVE_FIXTURE" }),
    })).status, 202);
    await waitFor(() => JSON.stringify(requests.at(-1).input).includes("WEB_ROTATE_ACTIVE_FIXTURE"), "active turn before link rotation");
    await command("/web rotate-id", "Web link ID rotated.");
    const rotatedConfig = JSON.parse(await readFile(path.join(home, "config.json"), "utf8"));
    linkId = rotatedConfig.web.workspaces[localWorkspace].id;
    assert.notEqual(linkId, oldId);
    try { while (!(await oldReader.read()).done) { /* Drain bytes already sent before rotation. */ } }
    catch (error) { if (streamDeadline.aborted) throw error; }
    assert.equal(streamDeadline.aborted, false, "rotation disconnects the old event stream without waiting for the turn");
    assert.equal((await fetch(`${origin}/chat/${linkId}`)).status, 200);
    assert.equal((await fetch(privateUrl)).status, 404, "the old chat link no longer works");
    assert.equal((await fetch(debugUrl)).status, 404, "the old debug link no longer works");
    assert.equal((await fetch(`${origin}/share/${oldId}/public-example/index.html`)).status, 404);
    assert.equal(await (await fetch(`${origin}/share/${linkId}/public-example/index.html`)).text(), "<h1>Unpublished edit</h1>");
    assert.equal((await webFetch(`/v1/sessions/${id}/messages`, {}, oldId)).status, 404, "a known session ID does not bypass rotation");
    assert.equal((await fetch(`${origin}/v1/sessions/${id}`)).status, 404, "session access requires the current credential");
    assert.equal((await fetch(`${origin}/v1/sessions/${id}/messages?linkId=${linkId}`)).status, 404,
      "other session routes do not accept the event stream query credential");
    assert.equal((await fetch(`${eventUrl}?linkId=${oldId}`, { signal: AbortSignal.timeout(8000) })).status, 404,
      "the old event stream URL cannot reconnect");
    assert.deepEqual(await (await webFetch(`/v1/sessions/${id}`)).json().then(({ id, status }) => ({ id, status })), { id, status: "running" });
    const newEvents = await fetch(`${eventUrl}?linkId=${linkId}`, { signal: AbortSignal.timeout(8000) });
    assert.equal(newEvents.status, 200);
    await newEvents.body.cancel();
    rotationTurn.resolve();
    await waitFor(async () => (await (await webFetch(`/v1/sessions/${id}`)).json()).status === "idle", "same Web turn completing after rotation");
    assert.match(JSON.stringify(await history()), /WEB_ROTATE_ACTIVE_FIXTURE/);
    assert.equal(await (await fetch(artifactUrl)).text(), artifactHtml, "public sharing is independent of the Web link");

    const configFile = path.join(home, "config.json");
    await writeFile(configFile, "invalid JSON");
    await command("/web rotate-id", "Web access remains disabled.");
    assert.equal((await fetch(`${origin}/chat/${linkId}`)).status, 404, "config write failure does not restore the revoked link");
    assert.equal((await webFetch(`/v1/sessions/${id}`)).status, 404);
    await writeFile(configFile, JSON.stringify(rotatedConfig));
    await command("/web rotate-id", "Web link ID rotated.");
    const retried = JSON.parse(await readFile(configFile, "utf8"));
    linkId = retried.web.workspaces[localWorkspace].id;
    assert.equal((await fetch(`${origin}/chat/${linkId}`)).status, 200, "retry restores browser access with a new link");
    send("\x04");
    await waitFor(() => exitCode !== undefined, "TUI exit with owned Web server");
    assert.equal(await finished, 0, stderr);
    assert.equal(await webListenerClosed(port), true, "TUI exit closes the Web listener");
    await waitFor(() => authenticated.size === 0, "IM exit cleanup");
    return "TUI/Web/TUI continuation, startup rollback, scheduled tasks and progressive skill read, WeCom SDK input/reply/source delivery, WeChat SQLite/fault isolation, current model and effort, files/assets, Web/IM/scheduled artifact publication and restart, clear, preferences, stable workspace URL and rotation, and exit cleanup passed";
  } catch (error) {
    try {
      const status = JSON.parse(await readFile(path.join(workspace, ".dscode/schedules.status.json"), "utf8"));
      error.message += `\nSchedule diagnostic: ${JSON.stringify({ valid: status.valid, operational: status.operational, taskCount: status.taskCount,
        tasks: status.tasks.map(task => ({ id: task.id, nextRunAt: task.nextRunAt, lastRun: task.lastRun, lastSkip: task.lastSkip })) })}; model requests: ${requests.length}`;
    } catch { /* Preserve the original acceptance failure. */ }
    verificationError = error;
    throw error;
  } finally {
    rotationTurn.resolve();
    try {
      child?.stdin.end();
      if (child && exitCode === undefined) {
        terminatePty(child);
        await new Promise(resolve => child.once("close", resolve));
      }
      provider.closeAllConnections();
      await new Promise(resolve => provider.close(resolve));
      for (const socket of im.clients) socket.terminate();
      await new Promise(resolve => im.close(resolve));
      await removeHandoffFixture(root);
    } catch (cleanupError) {
      if (verificationError) {
        throw new AggregateError([verificationError, cleanupError],
          `${verificationError.message}\nFixture cleanup also failed: ${cleanupError.message}`, { cause: verificationError });
      }
      throw cleanupError;
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await verifyWebHandoff({ args: [path.resolve(process.argv[2] ?? "dist/bundle/cli.js")] }));
}
