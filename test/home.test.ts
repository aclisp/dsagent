import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getDSCodeHome,
  getDSCodeSessionsDir,
  initializeDSCodeHome,
} from "../packages/core/src/home.ts";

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

  it("disables cache warming by default without replacing runtime preferences", async () => {
    const home = await temporaryDirectory();
    process.env.DSCODE_HOME = home;
    process.env.DSCODE_SESSIONS_DIR = path.join(home, "sessions");
    const settingsPath = path.join(home, "settings.json");
    await fs.writeFile(settingsPath, JSON.stringify({ theme: "custom" }));
    await initializeDSCodeHome();
    expect(JSON.parse(await fs.readFile(settingsPath, "utf8"))).toEqual({
      theme: "custom", cacheWarming: "off",
    });
    const optedIn = '{"theme":"custom","cacheWarming":"idle"}\n';
    await fs.writeFile(settingsPath, optedIn);
    await initializeDSCodeHome();
    expect(await fs.readFile(settingsPath, "utf8")).toBe(optedIn);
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
