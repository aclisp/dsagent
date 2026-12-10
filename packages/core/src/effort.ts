import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { defaultEffortForProvider, isSupportedProviderId } from "./providers.ts";
import type { DSCodeRuntimeOptions } from "./runtime-options.ts";

export function getDSCodeEffortDefault(
  model: { provider: string; id: string },
  settings: ReturnType<ExtensionAPI["getSettings"]>,
): ThinkingLevel | undefined {
  if (settings.modelThinkingLevels?.[`${model.provider}/${model.id}`] !== undefined ||
    settings.defaultThinkingLevel !== undefined || !isSupportedProviderId(model.provider)) return undefined;
  return defaultEffortForProvider(model.provider) as ThinkingLevel;
}

/** Let Pi resolve explicit overrides, restored sessions, and settings before product defaults. */
export function registerEffortDefaults(pi: ExtensionAPI, options: DSCodeRuntimeOptions): void {
  pi.on("session_start", (event, ctx) => {
    if (event.reason === "reload" || options.effort !== undefined || !ctx.model) return;
    if (ctx.sessionManager.buildSessionProjection().messages.length > 0) return;

    const effort = getDSCodeEffortDefault(ctx.model, pi.getSettings());
    if (effort !== undefined) pi.setThinkingLevel(effort);
  });
}
