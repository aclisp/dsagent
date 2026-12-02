import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureDSCodeUiDefaults } from "../packages/core/src/ui-defaults.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true })));
});

describe("DSCode UI defaults", () => {
  it("preserves an explicit adaptive theme and leaves existing version markers alone", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-ui-"));
    temporaryDirectories.push(directory);
    await fs.writeFile(path.join(directory, "settings.json"), JSON.stringify({
      theme: "light/dark",
      quietStartup: false,
      collapseChangelog: true,
      dscodeUiDefaultsVersion: 1,
    }));
    await ensureDSCodeUiDefaults(directory);
    const settings = JSON.parse(await fs.readFile(path.join(directory, "settings.json"), "utf8"));
    expect(settings.theme).toBe("light/dark");
    expect(settings.quietStartup).toBe(false);
    expect(settings.dscodeUiDefaultsVersion).toBe(1);
    const initialized = await fs.readFile(path.join(directory, "settings.json"), "utf8");
    await ensureDSCodeUiDefaults(directory);
    expect(await fs.readFile(path.join(directory, "settings.json"), "utf8")).toBe(initialized);
  });

  it.each(["light", "dark"])("keeps the explicit %s theme without a version marker", async (theme) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-ui-"));
    temporaryDirectories.push(directory);
    await fs.writeFile(path.join(directory, "settings.json"), JSON.stringify({ theme }));
    await ensureDSCodeUiDefaults(directory);
    const settings = JSON.parse(await fs.readFile(path.join(directory, "settings.json"), "utf8"));
    expect(settings).toEqual({
      theme,
      quietStartup: true,
      collapseChangelog: true,
      showHardwareCursor: true,
      hideThinkingBlock: true,
      tuiMode: "fullscreen",
      fullscreenExitOutput: "transcript",
      fullscreenScrollbar: "hidden",
    });
  });

  it("adds the blinking cursor default while respecting an explicit startup preference", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-ui-"));
    temporaryDirectories.push(directory);
    await fs.writeFile(path.join(directory, "settings.json"), '{"quietStartup":false}\n');
    await ensureDSCodeUiDefaults(directory);
    expect(JSON.parse(await fs.readFile(path.join(directory, "settings.json"), "utf8"))).toEqual({
      quietStartup: false,
      collapseChangelog: true,
      showHardwareCursor: true,
      theme: "dscode-light/dscode-dark",
      hideThinkingBlock: true,
      tuiMode: "fullscreen",
      fullscreenExitOutput: "transcript",
      fullscreenScrollbar: "hidden",
    });
  });

  it("does not rewrite a fully configured settings file", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-ui-"));
    temporaryDirectories.push(directory);
    const contents = `${JSON.stringify({
      theme: "light",
      quietStartup: true,
      collapseChangelog: false,
      showHardwareCursor: false,
      hideThinkingBlock: false,
      tuiMode: "regular",
      fullscreenExitOutput: "resume-hint",
      fullscreenScrollbar: "always",
      dscodeUiDefaultsVersion: 2,
    })}\n`;
    await fs.writeFile(path.join(directory, "settings.json"), contents);
    await ensureDSCodeUiDefaults(directory);
    expect(await fs.readFile(path.join(directory, "settings.json"), "utf8")).toBe(contents);
  });

  it("applies the default theme when missing even if a version marker is present", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-ui-"));
    temporaryDirectories.push(directory);
    await fs.writeFile(path.join(directory, "settings.json"), JSON.stringify({
      quietStartup: false,
      collapseChangelog: true,
      showHardwareCursor: false,
      dscodeUiDefaultsVersion: 2,
    }));
    await ensureDSCodeUiDefaults(directory);
    expect(JSON.parse(await fs.readFile(path.join(directory, "settings.json"), "utf8"))).toEqual({
      theme: "dscode-light/dscode-dark",
      quietStartup: false,
      collapseChangelog: true,
      showHardwareCursor: false,
      hideThinkingBlock: true,
      tuiMode: "fullscreen",
      fullscreenExitOutput: "transcript",
      fullscreenScrollbar: "hidden",
      dscodeUiDefaultsVersion: 2,
    });
  });

  it("keeps custom themes", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-ui-"));
    temporaryDirectories.push(directory);
    await fs.writeFile(
      path.join(directory, "settings.json"),
      '{"theme":"catppuccin","quietStartup":true,"showHardwareCursor":true}\n',
    );
    await ensureDSCodeUiDefaults(directory);
    expect(JSON.parse(await fs.readFile(path.join(directory, "settings.json"), "utf8"))).toEqual({
      theme: "catppuccin",
      quietStartup: true,
      collapseChangelog: true,
      showHardwareCursor: true,
      hideThinkingBlock: true,
      tuiMode: "fullscreen",
      fullscreenExitOutput: "transcript",
      fullscreenScrollbar: "hidden",
    });
  });
});
