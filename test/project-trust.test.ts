import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerDSCodeProjectTrust } from "../packages/core/src/project-trust.ts";
import { InteractiveScheduler } from "../packages/core/src/interactive-scheduler.ts";
import type { TuiScheduledTurns } from "../packages/core/src/tui-scheduled-turns.ts";

describe("DSCode project trust", () => {
  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(
      temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
    );
  });

  it("replaces the runtime prompt with DSCode-only language", async () => {
    const agentDir = await temporaryAgentDir();
    let handler: ((event: any, ctx: any) => Promise<any>) | undefined;
    const pi = {
      on(event: string, next: typeof handler) {
        if (event === "project_trust") handler = next;
      },
    } as unknown as ExtensionAPI;
    registerDSCodeProjectTrust(pi, agentDir);
    let title = "";
    const result = await handler!(
      { type: "project_trust", cwd: "/work/project" },
      {
        hasUI: true,
        ui: {
          select: async (nextTitle: string) => {
            title = nextTitle;
            return "Trust this project";
          },
          notify: () => undefined,
        },
      },
    );

    expect(result).toEqual({ trusted: "yes", remember: true });
    expect(title).toContain("Trust this DSCode project?");
    expect(title).not.toMatch(/(?:^|\W)pi(?:\W|$)|\.pi/iu);
  });

  it("fails closed without an interactive UI", async () => {
    const agentDir = await temporaryAgentDir();
    let handler: ((event: any, ctx: any) => Promise<any>) | undefined;
    const pi = {
      on(event: string, next: typeof handler) {
        if (event === "project_trust") handler = next;
      },
    } as unknown as ExtensionAPI;
    registerDSCodeProjectTrust(pi, agentDir);
    await expect(
      handler!(
        { type: "project_trust", cwd: "/work/project" },
        { hasUI: false, ui: { notify: () => undefined } },
      ),
    ).resolves.toEqual({ trusted: "no" });
  });

  it("does not auto-run an existing schedule on Pi's implicit trust", async () => {
    const cwd = await temporaryAgentDir();
    vi.stubEnv("DSCODE_HOME", await temporaryAgentDir());
    await mkdir(path.join(cwd, ".dscode"));
    await writeFile(path.join(cwd, ".dscode/schedules.yaml"), "version: 1\ntasks: []\n");
    const select = vi.fn(async () => "Do not trust for this session only");
    const ctx = { cwd, isProjectTrusted: () => true, hasUI: true, ui: { select, notify: vi.fn() } } as unknown as ExtensionContext;
    const open = vi.fn();
    const scheduler = new InteractiveScheduler(open);
    const turns = { busy: false, port: {}, detach() {} } as TuiScheduledTurns;
    try {
      await scheduler.attach(ctx, turns);
      expect(select).toHaveBeenCalledOnce();
      expect(open).not.toHaveBeenCalled();
      expect(await scheduler.prepareEdit()).toBe(false);
      expect(select).toHaveBeenCalledOnce();
    } finally { await scheduler.close(); }
  });

  it("asks for project trust on the first schedule edit, not on empty workspace startup", async () => {
    const cwd = await temporaryAgentDir();
    vi.stubEnv("DSCODE_HOME", await temporaryAgentDir());
    const select = vi.fn(async () => "Trust for this session only");
    const ctx = { cwd, isProjectTrusted: () => true, hasUI: true, ui: { select, notify: vi.fn() } } as unknown as ExtensionContext;
    const owner = { setTarget: vi.fn(), status: () => "running", close: vi.fn(async () => {}) };
    const open = vi.fn(async () => owner);
    const scheduler = new InteractiveScheduler(open);
    const turns = { busy: false, port: {}, detach() {} } as TuiScheduledTurns;
    try {
      await scheduler.attach(ctx, turns);
      expect(select).not.toHaveBeenCalled();
      expect(await scheduler.prepareEdit()).toBe(true);
      expect(select).toHaveBeenCalledOnce();
      expect(open).toHaveBeenCalledOnce();
      expect(owner.setTarget).toHaveBeenCalledWith({ kind: "tui", workspaceId: cwd, port: turns.port });
    } finally { await scheduler.close(); }
  });

  async function temporaryAgentDir(): Promise<string> {
    const directory = await mkdtemp(path.join(os.tmpdir(), "dscode-trust-test-"));
    temporaryDirectories.push(directory);
    return directory;
  }
});
