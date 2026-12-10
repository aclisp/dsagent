import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { InteractiveMode, type AgentSession, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { getDSCodeEffortDefault } from "./effort.ts";
import { defaultModelForProvider, isSupportedProviderId } from "./providers.ts";

const PATCH_MARKER = Symbol.for("dscode.login-defaults");

interface RuntimeInteractiveMode {
  session: AgentSession;
  settingsManager: SettingsManager;
  showWarning(message: string): void;
}

interface RuntimeInteractivePrototype {
  [PATCH_MARKER]?: boolean;
  completeProviderAuthentication(
    this: RuntimeInteractiveMode,
    providerId: string,
    providerName: string,
    authType: "api_key" | "oauth",
    previousModel: AgentSession["model"],
  ): Promise<void>;
}

/** Use Pi's login dialogs and credential store, but select DSCode's defaults after authentication succeeds. */
export function installDSCodeLoginDefaults(explicitEffort?: ThinkingLevel): void {
  const prototype = InteractiveMode.prototype as unknown as RuntimeInteractivePrototype;
  if (prototype[PATCH_MARKER]) return;
  const complete = prototype.completeProviderAuthentication;
  if (typeof complete !== "function") {
    throw new Error("Pi InteractiveMode.completeProviderAuthentication changed; review DSCode login defaults");
  }
  prototype[PATCH_MARKER] = true;

  prototype.completeProviderAuthentication = async function (providerId, providerName, authType, previousModel) {
    const { session, settingsManager } = this;
    const model = isSupportedProviderId(providerId)
      ? session.modelRuntime.getModel(providerId, defaultModelForProvider(providerId))
      : undefined;
    if (!model) return complete.call(this, providerId, providerName, authType, previousModel);

    try {
      await session.setModel(model, { persist: true });
    } catch (error) {
      this.showWarning(`Could not select ${model.id} after login: ${error instanceof Error ? error.message : String(error)}`);
      return complete.call(this, providerId, providerName, authType, previousModel);
    }
    const effort = explicitEffort ?? getDSCodeEffortDefault(model, settingsManager.getSettings());
    if (effort !== undefined) session.setThinkingLevel(effort);
    await settingsManager.flush();

    // Keep Pi's status and catalogue refresh, but skip its selection when the login started without a model.
    return complete.call(this, providerId, providerName, authType, model);
  };
}
