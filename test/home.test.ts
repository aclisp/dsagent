import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getDSCodeHome,
  getDSCodeSessionsDir,
  initializeDSCodeHome,
  partitionSessionFile,
} from "../packages/core/src/home.ts";
import { getSessionPosition, loadSessionPosition } from "../packages/core/src/session-handoff.ts";

describe("DSCode home", () => {
  const temporaryDirectories: string[] = [];
  const originalEnvironment = {
    home: process.env.DSCODE_HOME,
    sessions: process.env.DSCODE_SESSIONS_DIR,
    piHome: process.env.PI_CODING_AGENT_DIR,
    piSessions: process.env.PI_CODING_AGENT_SESSION_DIR,
  };

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    restore("DSCODE_HOME", originalEnvironment.home);
    restore("DSCODE_SESSIONS_DIR", originalEnvironment.sessions);
    restore("PI_CODING_AGENT_DIR", originalEnvironment.piHome);
    restore("PI_CODING_AGENT_SESSION_DIR", originalEnvironment.piSessions);
    await Promise.all(
      temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true })),
    );
  });

  it("isolates the runtime from inherited Pi paths", async () => {
    const root = await temporaryDirectory();
    process.env.DSCODE_HOME = path.join(root, "home");
    process.env.DSCODE_SESSIONS_DIR = path.join(root, "history");
    process.env.PI_CODING_AGENT_DIR = path.join(root, ".pi", "agent");
    process.env.PI_CODING_AGENT_SESSION_DIR = path.join(root, ".pi", "sessions");

    await initializeDSCodeHome();

    expect(getDSCodeHome()).toBe(path.join(root, "home"));
    expect(getDSCodeSessionsDir()).toBe(path.join(root, "history"));
    expect(process.env.PI_CODING_AGENT_DIR).toBe(path.join(root, "home"));
    expect(process.env.PI_CODING_AGENT_SESSION_DIR).toBe(path.join(root, "history"));
    await expect(fs.stat(path.join(root, "home"))).resolves.toBeDefined();
    await expect(fs.stat(path.join(root, "history"))).resolves.toBeDefined();
  });

  it("does not import files from an agent subdirectory during default-home startup", async () => {
    const root = await temporaryDirectory();
    const home = path.join(root, ".dscode");
    vi.spyOn(os, "homedir").mockReturnValue(root);
    vi.stubEnv("DSCODE_HOME", undefined);
    vi.stubEnv("DSCODE_SESSIONS_DIR", undefined);
    vi.stubEnv("DSCODE_ARCHIVED_SESSIONS_DIR", undefined);
    await fs.mkdir(path.join(home, "agent"), { recursive: true });
    await fs.writeFile(path.join(home, "agent", "auth.json"), "{}\n");
    const trust = path.join(home, "trust.json");
    await fs.writeFile(trust, "{}\n");
    await fs.chmod(trust, 0o644);

    expect(await initializeDSCodeHome()).toBe(home);

    await expect(fs.stat(path.join(home, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(home, "agent", "auth.json"), "utf8")).toBe("{}\n");
    if (process.platform !== "win32") expect((await fs.stat(trust)).mode & 0o777).toBe(0o600);
  });

  it("leaves cache warming to Pi without changing existing preferences", async () => {
    const home = await temporaryDirectory();
    process.env.DSCODE_HOME = home;
    process.env.DSCODE_SESSIONS_DIR = path.join(home, "sessions");
    const settingsPath = path.join(home, "settings.json");
    await initializeDSCodeHome();
    await expect(fs.stat(settingsPath)).rejects.toMatchObject({ code: "ENOENT" });
    for (const settings of ['{"theme":"custom"}\n', '{"cacheWarming":"off"}\n']) {
      await fs.writeFile(settingsPath, settings);
      await initializeDSCodeHome();
      expect(await fs.readFile(settingsPath, "utf8")).toBe(settings);
    }
  });

  it("can hand off an entry appended while publishing the date partition", async () => {
    const root = await temporaryDirectory();
    vi.stubEnv("DSCODE_SESSIONS_DIR", root);
    const writer = SessionManager.create(root, root);
    writer.appendMessage({ role: "user", content: "before handoff", timestamp: 1 });
    const link = fs.link;
    vi.spyOn(fs, "link").mockImplementationOnce((from, to) => {
      writer.appendSessionInfo("Handoff & Review");
      return link(from, to);
    });

    const paths = await partitionSessionFile(writer.getSessionFile()!);
    const reader = SessionManager.create(root, root);
    loadSessionPosition(reader, getSessionPosition(writer)!);
    expect(reader.getSessionName()).toBe("Handoff & Review");
    expect(paths.storagePath).not.toBe(paths.runtimePath);
    expect(await partitionSessionFile(paths.runtimePath)).toEqual(paths);
  });

  it("leaves both transcripts intact on a partition path collision", async () => {
    const root = await temporaryDirectory();
    vi.stubEnv("DSCODE_SESSIONS_DIR", root);
    const file = path.join(root, "session.jsonl");
    const dir = path.join(root, "2026", "12", "04");
    const header = '{"timestamp":"2026-12-04T00:00:00Z"}\n';
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, header);
    const collision = path.join(dir, path.basename(file));
    await fs.writeFile(collision, "other transcript\n");
    expect(await partitionSessionFile(file)).toEqual({ runtimePath: file, storagePath: file });
    expect(await fs.readFile(file, "utf8")).toBe(header);
    expect(await fs.readFile(collision, "utf8")).toBe("other transcript\n");
  });

  async function temporaryDirectory(): Promise<string> {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-home-test-"));
    temporaryDirectories.push(directory);
    return directory;
  }
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
