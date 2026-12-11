import QRCode from "qrcode";
import { getDSCodeHome, webOrigin, type StartWebContinuationOptions, type WebContinuationService } from "@aclisp/dsagent-core/session-runtime";
import type { HttpSessionControl } from "@aclisp/dsagent-http-adapter";
import { resolveChatAgentName } from "./chat-page.ts";
import { createWebUiServer } from "./web-ui-server.ts";
import { configuredContinuationProviders } from "./configured-chat-providers.ts";
import type { WebBackgroundServices } from "./background-services.ts";
import { ContinuationAccess } from "./continuation-access.ts";

export async function startWebContinuation(options: StartWebContinuationOptions): Promise<WebContinuationService> {
  const workspaceId = "workspace";
  const origin = webOrigin(options.network);
  const getLink = async (id: string) => {
    const url = `${origin}/chat/${id}`;
    return { url, qr: await QRCode.toString(url, { type: "terminal", small: true }) };
  };
  let link: Awaited<ReturnType<typeof getLink>> | undefined = await getLink(options.linkId);
  const access = new ContinuationAccess(options.linkId);
  let control: HttpSessionControl | undefined;
  let background: WebBackgroundServices | undefined;
  const maxUploadBytes = 100 * 1024 * 1024;
  const providers = await configuredContinuationProviders({
    homePath: getDSCodeHome(), workspacePath: options.runtimeOptions.cwd, maxUploadBytes,
  });
  const server = await createWebUiServer({
    workspaces: { [workspaceId]: options.runtimeOptions.cwd },
    continuationAccess: access,
    runtimeOptions: options.runtimeOptions,
    sessionDir: options.sessionDir,
    initialPosition: options.position,
    deferAdmission: true,
    deferBackgroundServices: true,
    strictBackgroundStartup: true,
    ...(options.sharedScheduler !== undefined ? { sharedScheduler: options.sharedScheduler } : {}),
    chatProviders: providers,
    onBackgroundServices: services => { background = services; },
    ...(options.onNotice ? { onBackgroundNotice: options.onNotice } : {}),
    ...(options.sessionName ? { newSessionName: options.sessionName } : {}),
    chatAgentName: resolveChatAgentName(options.sessionName),
    maxUploadBytes,
    requireWorkspaceIdForSessionList: true,
    onSessionControl: (value) => { control = value; },
  }).catch(async error => {
    await Promise.allSettled(providers.map(provider => provider.dispose?.()));
    throw error;
  });
  let stopping = false;
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    stopping = true;
    control!.closeAdmission();
    return closePromise ??= server.close();
  };
  try {
    await server.listen({ host: options.network.host, port: options.network.port });
  } catch (error) {
    await close();
    throw error;
  }
  const stopped = (error?: unknown): void => {
    if (stopping) return;
    options.onStopped(error);
    void close().catch((cleanupError: unknown) => options.onStopped(cleanupError));
  };
  server.server.once("close", () => stopped());
  server.server.once("error", stopped);
  return {
    get url() { return link?.url; },
    get qr() { return link?.qr; },
    async rotateLink(id, save) {
      access.revoke();
      link = undefined;
      await save();
      const next = await getLink(id);
      if (stopping) return;
      access.enable(id);
      link = next;
    },
    activate() { control!.openAdmission(); background!.start(); },
    status: () => background!.status(),
    prepareTakeback: () => control!.prepareTakeback(workspaceId),
    suspendForTakeback() {
      const position = control!.suspendForTakeback(workspaceId);
      background!.suspend();
      return position;
    },
    resumeAfterTakeback() { control!.openAdmission(); background!.resume(); },
    close,
  };
}
