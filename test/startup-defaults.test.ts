import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureDSCodeStartupDefaults } from "../packages/core/src/startup-defaults.ts";

const temporaryDirectories: string[] = [];
const defaultModelSettings = { defaultProvider: "deepseek", defaultModel: "deepseek-flash" };

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true })));
});

describe("DSCode startup defaults", () => {
  it("sets the model and fullscreen exit defaults when creating a settings file", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-ui-"));
    temporaryDirectories.push(directory);
    await ensureDSCodeStartupDefaults(directory);
    expect(JSON.parse(await fs.readFile(path.join(directory, "settings.json"), "utf8"))).toMatchObject({
      ...defaultModelSettings,
      theme: "dscode-light/dscode-dark",
      radiusIntroShown: true,
      fullscreenExitOutput: "resume-hint",
    });
  });

  it.each([
    { settings: {}, expected: defaultModelSettings },
    { settings: { defaultProvider: "openai" }, expected: { defaultProvider: "openai", defaultModel: "gpt-6.1-terra" } },
    { settings: { defaultModel: "deepseek-v4-pro" }, expected: { defaultProvider: "deepseek", defaultModel: "deepseek-v4-pro" } },
    { settings: { defaultProvider: "custom-provider" }, expected: { defaultProvider: "custom-provider", defaultModel: undefined } },
  ])("fills missing model defaults without replacing $settings", async ({ settings, expected }) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-ui-"));
    temporaryDirectories.push(directory);
    const settingsPath = path.join(directory, "settings.json");
    await fs.writeFile(settingsPath, JSON.stringify(settings));
    await ensureDSCodeStartupDefaults(directory);
    const { defaultProvider, defaultModel } = JSON.parse(await fs.readFile(settingsPath, "utf8"));
    expect({ defaultProvider, defaultModel }).toEqual(expected);
  });

  it("preserves an explicit adaptive theme and leaves existing version markers alone", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-ui-"));
    temporaryDirectories.push(directory);
    await fs.writeFile(path.join(directory, "settings.json"), JSON.stringify({
      theme: "light/dark",
      quietStartup: false,
      collapseChangelog: true,
      dscodeUiDefaultsVersion: 1,
      defaultProvider: "openai",
      defaultModel: "custom-model",
    }));
    await ensureDSCodeStartupDefaults(directory);
    const settings = JSON.parse(await fs.readFile(path.join(directory, "settings.json"), "utf8"));
    expect(settings.theme).toBe("light/dark");
    expect(settings.quietStartup).toBe(false);
    expect(settings.dscodeUiDefaultsVersion).toBe(1);
    expect(settings.defaultProvider).toBe("openai");
    expect(settings.defaultModel).toBe("custom-model");
    const initialized = await fs.readFile(path.join(directory, "settings.json"), "utf8");
    await ensureDSCodeStartupDefaults(directory);
    expect(await fs.readFile(path.join(directory, "settings.json"), "utf8")).toBe(initialized);
  });

  it.each(["light", "dark"])("keeps the explicit %s theme without a version marker", async (theme) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-ui-"));
    temporaryDirectories.push(directory);
    await fs.writeFile(path.join(directory, "settings.json"), JSON.stringify({ theme }));
    await ensureDSCodeStartupDefaults(directory);
    const settings = JSON.parse(await fs.readFile(path.join(directory, "settings.json"), "utf8"));
    expect(settings).toEqual({
      ...defaultModelSettings,
      theme,
      quietStartup: true,
      radiusIntroShown: true,
      collapseChangelog: true,
      showHardwareCursor: true,
      hideThinkingBlock: true,
      tuiMode: "fullscreen",
      fullscreenExitOutput: "resume-hint",
      fullscreenScrollbar: "hidden",
    });
  });

  it("adds the blinking cursor default while respecting an explicit startup preference", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-ui-"));
    temporaryDirectories.push(directory);
    await fs.writeFile(path.join(directory, "settings.json"), '{"quietStartup":false}\n');
    await ensureDSCodeStartupDefaults(directory);
    expect(JSON.parse(await fs.readFile(path.join(directory, "settings.json"), "utf8"))).toEqual({
      ...defaultModelSettings,
      quietStartup: false,
      radiusIntroShown: true,
      collapseChangelog: true,
      showHardwareCursor: true,
      theme: "dscode-light/dscode-dark",
      hideThinkingBlock: true,
      tuiMode: "fullscreen",
      fullscreenExitOutput: "resume-hint",
      fullscreenScrollbar: "hidden",
    });
  });

  it("does not rewrite a fully configured settings file", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-ui-"));
    temporaryDirectories.push(directory);
    const contents = `${JSON.stringify({
      ...defaultModelSettings,
      theme: "light",
      quietStartup: true,
      radiusIntroShown: false,
      collapseChangelog: false,
      showHardwareCursor: false,
      hideThinkingBlock: false,
      tuiMode: "regular",
      fullscreenExitOutput: "transcript",
      fullscreenScrollbar: "always",
      dscodeUiDefaultsVersion: 2,
    })}\n`;
    await fs.writeFile(path.join(directory, "settings.json"), contents);
    await ensureDSCodeStartupDefaults(directory);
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
    await ensureDSCodeStartupDefaults(directory);
    expect(JSON.parse(await fs.readFile(path.join(directory, "settings.json"), "utf8"))).toEqual({
      ...defaultModelSettings,
      theme: "dscode-light/dscode-dark",
      quietStartup: false,
      radiusIntroShown: true,
      collapseChangelog: true,
      showHardwareCursor: false,
      hideThinkingBlock: true,
      tuiMode: "fullscreen",
      fullscreenExitOutput: "resume-hint",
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
    await ensureDSCodeStartupDefaults(directory);
    expect(JSON.parse(await fs.readFile(path.join(directory, "settings.json"), "utf8"))).toEqual({
      ...defaultModelSettings,
      theme: "catppuccin",
      quietStartup: true,
      radiusIntroShown: true,
      collapseChangelog: true,
      showHardwareCursor: true,
      hideThinkingBlock: true,
      tuiMode: "fullscreen",
      fullscreenExitOutput: "resume-hint",
      fullscreenScrollbar: "hidden",
    });
  });
});
