import fs from "node:fs/promises";
import path from "node:path";
import { defaultModelForProvider, isSupportedProviderId } from "./providers.ts";

interface DSCodePiSettings {
  defaultProvider?: string;
  defaultModel?: string;
  theme?: string;
  quietStartup?: boolean | "header";
  radiusIntroShown?: boolean;
  collapseChangelog?: boolean;
  showHardwareCursor?: boolean;
  hideThinkingBlock?: boolean;
  tuiMode?: "regular" | "fullscreen";
  fullscreenExitOutput?: "transcript" | "resume-hint";
  fullscreenScrollbar?: "auto" | "always" | "hidden";
  [key: string]: unknown;
}

const ADAPTIVE_THEME = "dscode-light/dscode-dark";

/** Fill missing model and TUI defaults without replacing preferences. */
export async function ensureDSCodeStartupDefaults(agentDirectory: string): Promise<void> {
  const settingsPath = path.join(agentDirectory, "settings.json");
  let settings: DSCodePiSettings;
  try {
    settings = JSON.parse(await fs.readFile(settingsPath, "utf8")) as DSCodePiSettings;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    settings = {};
  }
  let changed = false;
  if (settings.defaultProvider === undefined) {
    settings.defaultProvider = "deepseek";
    changed = true;
  }
  if (settings.defaultModel === undefined && isSupportedProviderId(settings.defaultProvider)) {
    settings.defaultModel = defaultModelForProvider(settings.defaultProvider);
    changed = true;
  }
  if (settings.theme === undefined) {
    settings.theme = ADAPTIVE_THEME;
    changed = true;
  }
  if (settings.quietStartup === undefined) {
    settings.quietStartup = true;
    changed = true;
  }
  // Pi's fullscreen Radius intro can intercept input after DSCode is ready.
  if (settings.radiusIntroShown === undefined) {
    settings.radiusIntroShown = true;
    changed = true;
  }
  if (settings.collapseChangelog === undefined) {
    settings.collapseChangelog = true;
    changed = true;
  }
  if (settings.showHardwareCursor === undefined) {
    settings.showHardwareCursor = true;
    changed = true;
  }
  if (settings.hideThinkingBlock === undefined) {
    settings.hideThinkingBlock = true;
    changed = true;
  }
  if (settings.tuiMode === undefined) {
    settings.tuiMode = "fullscreen";
    changed = true;
  }
  if (settings.fullscreenExitOutput === undefined) {
    settings.fullscreenExitOutput = "resume-hint";
    changed = true;
  }
  if (settings.fullscreenScrollbar === undefined) {
    settings.fullscreenScrollbar = "hidden";
    changed = true;
  }
  if (!changed) return;
  await fs.mkdir(agentDirectory, { recursive: true, mode: 0o700 });
  const temporary = `${settingsPath}.${process.pid}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temporary, settingsPath);
}
