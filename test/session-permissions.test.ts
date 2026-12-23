import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseRuntimeArgs } from "../packages/core/src/runtime-options.ts";
import { SessionPermissions } from "../packages/core/src/session-permissions.ts";

let home: string;
let manager: SessionManager;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-permissions-"));
  vi.stubEnv("DSCODE_HOME", home);
  vi.stubEnv("DSCODE_PERMISSION", undefined);
  vi.stubEnv("DSCODE_SANDBOX", undefined);
  manager = SessionManager.create(home, home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(home, { recursive: true, force: true });
});

function launch(argv: string[] = [], reload = false, mode = "tui") {
  const { options, accessOverrides } = parseRuntimeArgs(argv);
  const permissions = new SessionPermissions(home, accessOverrides);
  const pi = { appendEntry: manager.appendCustomEntry.bind(manager) } as unknown as ExtensionAPI;
  const ctx = { mode, cwd: home, sessionManager: manager, ui: { notify: vi.fn() } } as unknown as ExtensionContext;
  return permissions.restore(pi, ctx, options, reload);
}

const defaults = { permission: "auto", sandbox: "workspace-write", network: false };

it("persists startup settings before the first message, without creating an empty transcript or duplicating records", async () => {
  const state = launch(["--permission", "full", "--sandbox", "danger-full-access"]);
  const file = manager.getSessionFile()!;
  await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
  manager = SessionManager.open(file);
  const leaf = manager.getLeafId();
  expect(launch()).toEqual({ permission: "full", sandbox: "danger-full-access", network: false });
  expect(manager.getLeafId()).toBe(leaf);
  expect(launch([], false, "print")).toEqual(defaults);
  expect(manager.getLeafId()).toBe(leaf);
  expect(launch()).toEqual(state);
});

it("applies explicit settings per field and keeps the newest decision on the active branch", () => {
  launch(["--permission", "ask", "--sandbox", "read-only", "--network"]);
  const branch = manager.getLeafId()!;
  vi.stubEnv("DSCODE_PERMISSION", "full");
  vi.stubEnv("DSCODE_SANDBOX", "workspace-write");
  expect(launch(["--permission=auto"])).toEqual({ ...defaults, network: true });
  vi.stubEnv("DSCODE_PERMISSION", undefined);
  vi.stubEnv("DSCODE_SANDBOX", undefined);
  expect(launch(["--no-network"])).toEqual(defaults);
  manager.branch(branch);
  expect(launch(["-y"], true)).toEqual({ permission: "ask", sandbox: "read-only", network: true });
  expect(launch(["-y"]).permission).toBe("full");
  expect(launch(["--sandbox", "read-only"]).permission).toBe("auto");
});

it("does not elevate from edited, legacy or transplanted records or search past a newer invalid entry", () => {
  launch(["--permission", "full"]);
  const entry = manager.getLeafEntry()!;
  if (entry.type !== "custom") throw new Error("Missing permission snapshot");
  const data = entry.data as Record<string, unknown>;
  manager.appendCustomEntry("dscode-permission", { permission: "full" });
  expect(launch()).toEqual(defaults);
  data.network = true;
  manager.branch(entry.id);
  expect(launch()).toEqual(defaults);
  data.network = false;
  manager = SessionManager.create(home, home);
  manager.appendCustomEntry("dscode-permission", data);
  expect(launch()).toEqual(defaults);
});
