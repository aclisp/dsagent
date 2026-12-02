import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionRuntime,
  type AgentSessionRuntimeDiagnostic,
  type CreateAgentSessionFromServicesOptions,
  type CreateAgentSessionRuntimeFactory,
  SessionManager,
  SettingsManager,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  initTheme,
} from "@earendil-works/pi-coding-agent";
import {
  createDSCodeExtension,
  createDSCodePiBuiltins,
  getDSCodeSessionsDir,
  getSessionPosition,
  initializeDSCodeHome,
  parseRuntimeArgs,
  loadSessionPosition,
  type DSCodeRuntimeOptions,
  type DSCodeSessionRuntime,
  type SessionPosition,
} from "@aclisp/dsagent-core/session-runtime";
import type { ArtifactCommand } from "./artifact-command.ts";
import {
  createHttpUiBroker,
  type HttpUiBroker,
  type HttpUiBrokerListener,
} from "./ui-broker.ts";

export type AgentSessionStorage =
  | { type: "memory" }
  | { type: "persistent"; id?: string; initialName?: string }
  | { type: "resume"; id: string; position?: SessionPosition };

export class PersistedSessionAlreadyExistsError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`Persisted session already exists: ${sessionId}`);
    this.name = "PersistedSessionAlreadyExistsError";
    this.sessionId = sessionId;
  }
}

export class PersistedSessionNotFoundError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`Persisted session not found: ${sessionId}`);
    this.name = "PersistedSessionNotFoundError";
    this.sessionId = sessionId;
  }
}

export interface CreateAgentSessionHostOptions {
  cwd: string;
  runtimeArgs?: readonly string[];
  runtimeOptions?: DSCodeRuntimeOptions;
  uiBroker?: HttpUiBroker;
  session?: AgentSessionStorage;
  sessionDir?: string;
  scheduledTasks?: boolean;
  artifactCommand?: ArtifactCommand;
}

export interface AgentSessionHost {
  readonly session: AgentSession;
  readonly diagnostics: readonly AgentSessionRuntimeDiagnostic[];
  readonly uiBroker: HttpUiBroker;
  readonly handoff: DSCodeSessionRuntime;
  prompt(message: string): Promise<string | undefined>;
  abort(): Promise<void>;
  waitForIdle(): Promise<void>;
  subscribe(listener: HttpUiBrokerListener): () => void;
  dispose(): Promise<void>;
}

export async function createAgentSessionHost(
  options: CreateAgentSessionHostOptions,
): Promise<AgentSessionHost> {
  const cwd = path.resolve(options.cwd);
  const parsed = options.runtimeOptions
    ? { options: { ...options.runtimeOptions, cwd }, piArgs: [] }
    : parseHttpRuntimeArgs(options.runtimeArgs ?? [], cwd);
  const thinkingLevel = options.runtimeOptions?.effort ?? getThinkingLevel(parsed.piArgs);
  let sessionState: DSCodeSessionRuntime | undefined;

  const agentDir = await initializeDSCodeHome();
  // The TUI owns the process-global theme during continuation.
  if (!options.runtimeOptions) ensureThemeInitialized();
  const uiBroker = options.uiBroker ?? createHttpUiBroker();
  const sessionManager = await createSessionManager(cwd, options.session, options.sessionDir);
  const artifactCommand = options.artifactCommand;

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({
    cwd: runtimeCwd,
    agentDir: runtimeAgentDir,
    sessionManager: runtimeSessionManager,
    sessionStartEvent,
  }) => {
    const runtimeOptions = { ...parsed.options, cwd: runtimeCwd };
    const services = await createAgentSessionServices({
      cwd: runtimeCwd,
      agentDir: runtimeAgentDir,
      ...(runtimeOptions.projectTrusted !== undefined ? {
        settingsManager: SettingsManager.create(runtimeCwd, runtimeAgentDir, { projectTrusted: runtimeOptions.projectTrusted }),
      } : {}),
      resourceLoaderOptions: {
        noSkills: runtimeOptions.noSkills ?? false,
        additionalSkillPaths: [...runtimeOptions.additionalSkillPaths ?? []],
        extensionFactories: [...await createDSCodePiBuiltins(runtimeOptions), createDSCodeExtension(runtimeOptions, {
          scheduledTasks: options.scheduledTasks ?? false,
          ...(artifactCommand ? {
            artifactCommand(args, signal) {
              return artifactCommand(args, {
                workspacePath: runtimeCwd,
                sessionId: runtimeSessionManager.getSessionId(),
              }, signal);
            },
          } : {}),
          onSessionReady: (state) => { sessionState = state; },
        })],
      },
    });
    const model = services.modelRuntime.getModel(
      runtimeOptions.providerId,
      runtimeOptions.modelId,
    );
    if (!model) {
      throw new Error(
        `Model not found: ${runtimeOptions.providerId}/${runtimeOptions.modelId}`,
      );
    }

    const result = await createAgentSessionFromServices({
      services,
      sessionManager: runtimeSessionManager,
      ...(sessionStartEvent !== undefined ? { sessionStartEvent } : {}),
      model,
      ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
      // SDK `tools` is a permanent registry allowlist, not just the active set.
      // Core selects the initial active set; Pi owns MCP discovery and restoration.
      ...(runtimeOptions.noTools ? { noTools: "all" as const } : {}),
    });

    return {
      ...result,
      services,
      diagnostics: services.diagnostics,
    };
  };

  let runtime: AgentSessionRuntime | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    runtime = await createAgentSessionRuntime(createRuntime, {
      cwd,
      agentDir,
      sessionManager,
    });
    const session = runtime.session;
    uiBroker.attachBaseContext(session.extensionRunner.getUIContext());
    unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      uiBroker.publishSessionEvent(event);
    });
    await session.bindExtensions({
      mode: "rpc",
      uiContext: uiBroker.uiContext,
      onError(error) {
        uiBroker.publishExtensionError(error);
      },
    });
    // A handoff supplies the exact live tool selection rather than the usual
    // transcript/MCP startup defaults. Other HTTP hosts keep their current behavior.
    if (options.runtimeOptions) await sessionState!.restoreOptions(options.runtimeOptions);
    return createHost(runtime, uiBroker, unsubscribe, () => sessionState!);
  } catch (error) {
    unsubscribe?.();
    uiBroker.dispose();
    await runtime?.dispose();
    throw error;
  }
}

function createHost(
  runtime: AgentSessionRuntime,
  uiBroker: HttpUiBroker,
  unsubscribe: () => void,
  getSessionState: () => DSCodeSessionRuntime,
): AgentSessionHost {
  let disposePromise: Promise<void> | undefined;
  let disposalStarted = false;
  let unsubscribed = false;

  const assertActive = (): void => {
    if (disposalStarted) throw new Error("Agent session host is disposed");
  };

  return {
    get session() {
      return runtime.session;
    },
    get diagnostics() {
      return runtime.diagnostics;
    },
    uiBroker,
    handoff: {
      get sessionDir() { return getSessionState().sessionDir; },
      assertIdle: () => getSessionState().assertIdle(),
      // The manager remains readable after disposal, allowing /reload to retain
      // the final branch after abort/cleanup has finished writing its transcript.
      getPosition: () => getSessionPosition(runtime.session.sessionManager),
      getOptions: () => getSessionState().getOptions(),
      restoreOptions: (snapshot) => getSessionState().restoreOptions(snapshot),
    },
    async prompt(message) {
      assertActive();
      assertPromptSupported(message);
      let output: string | undefined;
      const unsubscribeOutput = runtime.session.subscribe((event) => {
        if (event.type === "message_end" && event.message.role === "assistant") {
          output = assistantText(event.message);
        }
      });
      try {
        await runtime.session.prompt(message, { source: "rpc" });
        return output;
      } finally {
        unsubscribeOutput();
      }
    },
    async abort() {
      assertActive();
      uiBroker.cancelPending();
      await runtime.session.abort();
    },
    async waitForIdle() {
      assertActive();
      await runtime.session.waitForIdle();
    },
    subscribe(listener) {
      assertActive();
      return uiBroker.subscribe(listener);
    },
    dispose() {
      disposalStarted = true;
      if (disposePromise) return disposePromise;

      const attempt = (async () => {
        uiBroker.dispose();
        if (!unsubscribed) {
          unsubscribe();
          unsubscribed = true;
        }
        await runtime.dispose();
      })();
      disposePromise = attempt;
      void attempt.catch(() => {
        if (disposePromise === attempt) disposePromise = undefined;
      });
      return attempt;
    },
  };
}

function assistantText(message: Extract<AgentMessage, { role: "assistant" }>): string | undefined {
  let text = "";
  for (const content of message.content) {
    if (content.type === "text") text += content.text;
  }
  return text.trim() || undefined;
}

const UNSUPPORTED_SESSION_COMMANDS = new Set([
  "base-url",
  "clear",
  "new",
  "resume",
  "fork",
  "clone",
  "import",
  "tree",
]);

function assertPromptSupported(message: string): void {
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(message.trim());
  const command = match?.[1]?.toLowerCase();
  if (command && UNSUPPORTED_SESSION_COMMANDS.has(command)) {
    throw new Error(`Session command /${command} is not supported by this host`);
  }
}

export function parseHttpRuntimeArgs(args: readonly string[], cwd = process.cwd()) {
  validateRuntimeArgs(args);
  const parsed = parseRuntimeArgs(["-C", cwd, ...args]);
  if (parsed.help || parsed.version) {
    throw new Error("Help and version flags are not supported by the direct session host");
  }
  return parsed;
}

async function createSessionManager(
  cwd: string,
  storage: AgentSessionStorage | undefined,
  sessionDir = getDSCodeSessionsDir(),
): Promise<SessionManager> {
  if (!storage || storage.type === "memory") return SessionManager.inMemory(cwd);

  if (storage.type === "persistent") {
    if (storage.id !== undefined) {
      const existing = (await SessionManager.list(cwd, sessionDir)).some(
        (session) => session.id === storage.id,
      );
      if (existing) throw new PersistedSessionAlreadyExistsError(storage.id);
    }
    const manager = SessionManager.create(
      cwd,
      sessionDir,
      storage.id !== undefined ? { id: storage.id } : undefined,
    );
    if (storage.initialName) manager.appendSessionInfo(storage.initialName);
    return manager;
  }

  if (storage.position) {
    if (storage.position.sessionId !== storage.id) throw new Error("Handoff session ID does not match the resumed session");
    const manager = SessionManager.create(cwd, sessionDir);
    loadSessionPosition(manager, storage.position);
    return manager;
  }
  const matches = (await SessionManager.list(cwd, sessionDir)).filter(
    (session) => session.id === storage.id,
  );
  if (matches.length === 0) throw new PersistedSessionNotFoundError(storage.id);
  if (matches.length > 1) {
    throw new Error(`Multiple persisted sessions found with ID: ${storage.id}`);
  }
  return SessionManager.open(matches[0]!.path, sessionDir, cwd);
}

export interface PersistedSessionSummary {
  id: string;
  name?: string;
  firstMessage: string;
  messageCount: number;
  modified: Date;
}

/** List persisted sessions for a workspace, most recently modified first. */
export async function listPersistedSessions(cwd: string, sessionDir = getDSCodeSessionsDir()): Promise<PersistedSessionSummary[]> {
  const infos = await SessionManager.list(cwd, sessionDir);
  return infos.map((info) => ({
    id: info.id,
    ...(info.name !== undefined ? { name: info.name } : {}),
    firstMessage: info.firstMessage,
    messageCount: info.messageCount,
    modified: info.modified,
  }));
}

let themeInitialized = false;

function ensureThemeInitialized(): void {
  if (themeInitialized) return;
  initTheme(undefined, false);
  themeInitialized = true;
}

type ThinkingLevel = NonNullable<
  CreateAgentSessionFromServicesOptions["thinkingLevel"]
>;

const VALUE_RUNTIME_FLAGS = new Set([
  "--provider",
  "--base-url",
  "--transport",
  "--prompt-contract",
  "--permission",
  "--sandbox",
  "--effort",
  "--thinking",
  "--model",
  "--tools",
  "--skill",
]);
const BOOLEAN_RUNTIME_FLAGS = new Set([
  "--network",
  "--no-tools",
  "--no-mcp",
  "--no-skills",
  "--no-resume",
]);
const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function validateRuntimeArgs(args: readonly string[]): void {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    const equals = argument.indexOf("=");
    const flag = equals === -1 ? argument : argument.slice(0, equals);
    const hasInlineValue = equals !== -1;

    if (BOOLEAN_RUNTIME_FLAGS.has(flag)) {
      if (hasInlineValue) throw new Error(`${flag} does not accept a value`);
      continue;
    }
    if (VALUE_RUNTIME_FLAGS.has(flag)) {
      if (!hasInlineValue) {
        if (args[index + 1] === undefined) throw new Error(`${flag} requires a value`);
        index += 1;
      }
      continue;
    }
    throw new Error(`Unsupported direct session argument: ${argument}`);
  }
}

function getThinkingLevel(args: readonly string[]): ThinkingLevel | undefined {
  const index = args.indexOf("--thinking");
  const value = index === -1 ? undefined : args[index + 1];
  if (value === undefined) return undefined;
  if (!THINKING_LEVELS.includes(value as ThinkingLevel)) {
    throw new Error(`Unsupported thinking level: ${value}`);
  }
  return value as ThinkingLevel;
}
