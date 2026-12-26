import { getBuiltinSkillPath } from "./builtin-skills.ts";
import type { InteractiveScheduler } from "./interactive-scheduler.ts";
import type { TuiScheduledTurns } from "./tui-scheduled-turns.ts";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  getCurrentSystemMessage,
  getSystemMessageText,
} from "@earendil-works/pi-ai";
import type {
  BashOperations,
  ExtensionAPI,
  ExtensionContext,
  InlineExtension,
  SessionEntry,
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { generateDiffString, renderDiff, VERSION as PI_VERSION } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  commandNeedsNetwork,
  detectSandboxBoundary,
  SessionAccessController,
  type AccessBoundary,
  type EffectiveAccess,
} from "./access.ts";
import { brandBlue } from "./brand.ts";
import { capturePatchCheckpoint, restoreCheckpoint, type PatchCheckpoint } from "./checkpoint.ts";
import { permissionSchema, type PermissionMode } from "./config.ts";
import { optimizeDeepSeekResponsesPayload } from "./deepseek.ts";
import { registerDeepSeekFiles } from "./deepseek-files.ts";
import { isStandalone } from "./distribution.ts";
import { registerEffortDefaults } from "./effort.ts";
import { registerNaturalExit } from "./exit.ts";
import { registerHooks } from "./hooks.ts";
import { registerLocalImageInput } from "./image-input.ts";
import { registerLlmMetrics } from "./llm-metrics.ts";
import { partitionSessionFile } from "./home.ts";
import { classifyLiteralCommand } from "./literal-command.ts";
import { ManagedProcessRegistry, type ManagedProcessResult } from "./managed-process.ts";
import { confirmMcpTool, type McpApprovalInfo } from "./mcp-confirmation.ts";
import { McpSessionPermissions } from "./mcp-permissions.ts";
import { isMcpResourceTool, isMcpTool } from "./pi-builtins.ts";
import { applyWorkspacePatch, PatchApplicationError, type ApplyPatchResult } from "./patch.ts";
import { discoverProjectCommands } from "./project-profile.ts";
import { registerDSCodeProjectTrust } from "./project-trust.ts";
import { defaultModelForProvider, parseSupportedProviderId } from "./providers.ts";
import { confirmDestructiveCommand } from "./destructive-command-confirmation.ts";
import {
  DEFAULT_DANGEROUS_COMMAND_INTENT,
  detectDangerousCommand,
  type DangerousCommandResult,
} from "./dangerous-command.ts";
import type { DSCodeRuntimeOptions } from "./runtime-options.ts";
import { executeSandboxedCommand, sandboxDescription, sandboxShellName, sandboxShellSyntax } from "./sandbox.ts";
import type { ShellSyntax } from "./shell.ts";
import { registerSessionCommands } from "./session-commands.ts";
import type { SessionPermissions } from "./session-permissions.ts";
import { getSessionPosition, type DSCodeSessionRuntime } from "./session-handoff.ts";
import type { WebContinuationController } from "./web-continuation.ts";
import { formatStatusReport } from "./status.ts";
import type { TerminalResume } from "./terminal-resume.ts";
import { normalizeDeepSeekBaseUrl, saveDeepSeekBaseUrl } from "./settings.ts";
import {
  normalizeDisplayText,
  oneLine,
  renderCollapsibleToolResult,
  renderToolCall,
  type ToolPresentationContext,
} from "./tool-ui.ts";
import { createDSCodeReadTool } from "./read-tool.ts";
import { formatThinkingLabel, registerCodingTui } from "./tui-experience.ts";
import { Workspace } from "./workspace.ts";
import { isWebTool, registerWebTools } from "./web-tools.ts";

const CHECKPOINT_ENTRY = "dscode-checkpoint";
const CHECKPOINT_UNDO_ENTRY = "dscode-checkpoint-undone";
const CHECKPOINT_TURN_ENTRY = "dscode-checkpoint-turn";
const DIFF_ENTRY = "dscode-diff";
const STANDALONE_DOCS = [
  "This standalone CLI omits local Pi docs/examples and disables user extensions and Pi package management.",
  `For questions about Pi, start at: https://raw.githubusercontent.com/earendil-works/pi/v${PI_VERSION}/packages/coding-agent/docs/index.md`,
].join("\n");

interface DiffEntryData {
  checkpointId: string;
  files: Array<{ path: string; status: string; diff: string }>;
}

interface CheckpointTurnState {
  activeStart: number | undefined;
  lastIds: string[] | undefined;
}

const askWithoutPromptTools = new Set([
  "read",
  "grep",
  "find",
  "ls",
]);

const execCommandParameters = Type.Object({
  cmd: Type.String({
    minLength: 1,
    description: "Shell command to execute from the current workspace",
  }),
  stdin_open: Type.Optional(Type.Boolean({
    description: "Keep stdin open as a pipe for later write_stdin input (default false).",
  })),
  yield_time_ms: Type.Optional(
    Type.Integer({
      minimum: 0,
      maximum: 30_000,
      description: "Return after this many milliseconds if the process is still running",
    }),
  ),
  timeout_ms: Type.Optional(
    Type.Union([
      // Report numeric bounds before the zero alternative when validation fails.
      Type.Integer({ minimum: 1_000, maximum: 600_000 }),
      Type.Literal(0),
    ], { description: "Process deadline in milliseconds (default 120000). Use 0 to disable the deadline for commands that may exceed the maximum timeout." }),
  ),
});

const writeStdinParameters = Type.Object({
  process_id: Type.String({
    minLength: 1,
    description: "Process ID returned by exec_command",
  }),
  chars: Type.Optional(Type.String({
    description: "Characters to write to stdin. Requires exec_command with stdin_open: true. Omit to poll the process.",
  })),
  eof: Type.Optional(Type.Boolean({
    description: "Close stdin after writing any chars.",
  })),
  yield_time_ms: Type.Optional(Type.Integer({
    minimum: 0,
    description: "Milliseconds to wait before returning. Defaults to 30000 for polls and 5000 for other operations.",
  })),
  terminate: Type.Optional(Type.Boolean({ description: "Terminate this process" })),
});

const applyPatchParameters = Type.Object({
  input: Type.String({
    minLength: 1,
    description: "A complete *** Begin Patch / *** End Patch patch with all file paths relative to the workspace root",
  }),
});

export interface DSCodeExtensionHooks {
  terminalResume?: TerminalResume;
  sessionPermissions?: SessionPermissions;
  webContinuation?: WebContinuationController;
  scheduledTasks?: boolean;
  schedules?: InteractiveScheduler;
  getTuiScheduledTurns?: (ctx: ExtensionContext) => TuiScheduledTurns | undefined;
  artifactCommand?: (args: readonly string[], signal?: AbortSignal) => Promise<AgentToolResult<unknown>>;
  onSessionReady?: (runtime: DSCodeSessionRuntime) => void;
}

export function createDSCodeExtension(
  options: DSCodeRuntimeOptions,
  hooks: DSCodeExtensionHooks = {},
): InlineExtension {
  const permissionModes = "ask|auto|full";
  return {
    name: "dscode",
    factory(pi) {
      registerDSCodeProjectTrust(pi, undefined, (cwd, trusted) => hooks.schedules?.recordTrust(cwd, trusted));
      const processes = new ManagedProcessRegistry();
      let approvalQueue = Promise.resolve();
      const enqueueApproval = <T>(handler: () => Promise<T>): Promise<T> => {
        const approval = approvalQueue.then(handler);
        approvalQueue = approval.then(() => {}, () => {});
        return approval;
      };
      const mcpPermissions = new McpSessionPermissions();
      let pendingRestoredTools: string[] = [];
      const activateRestoredTools = () => {
        if (pendingRestoredTools.length === 0) return;
        const registered = new Set(pi.getAllTools().map((tool) => tool.name));
        const ready = pendingRestoredTools.filter((name) => registered.has(name));
        if (ready.length) pi.setActiveTools([...new Set([...pi.getActiveTools(), ...ready])]);
        pendingRestoredTools = pendingRestoredTools.filter((name) => !registered.has(name));
      };
      let permission: PermissionMode = options.permission;
      const checkpoints: PatchCheckpoint[] = [];
      const undone = new Set<string>();
      const checkpointTurn: CheckpointTurnState = { activeStart: undefined, lastIds: undefined };
      let projectCommands: string[] = [];
      let lastAgentFailed = false;
      let sessionPartition = Promise.resolve();
      const access = new SessionAccessController(options.sandbox, options.network);
      const sessionAccess = () => ({ permission, ...access.base });
      const refreshResume = (ctx: ExtensionContext) => hooks.terminalResume?.refresh(ctx, sessionAccess());
      const effectiveAccess = (): EffectiveAccess => access.effective(permission);
      let currentContext: ExtensionContext;
      const sessionRuntime: DSCodeSessionRuntime = {
        get sessionDir() { return currentContext.sessionManager.getSessionDir(); },
        assertIdle() {
          if (!currentContext.isIdle() || currentContext.hasPendingMessages() || hooks.schedules?.busy) {
            throw new Error("Finish the current turn, approval, or queued work before handing off.");
          }
          if (processes.list().some((job) => job.running)) {
            throw new Error("Stop or finish running /jobs before handing off.");
          }
        },
        getPosition: () => getSessionPosition(currentContext.sessionManager),
        getOptions: () => ({
          ...options,
          cwd: currentContext.cwd,
          providerId: parseSupportedProviderId(currentContext.model?.provider ?? options.providerId),
          modelId: currentContext.model?.id ?? options.modelId,
          effort: pi.getThinkingLevel(),
          ...sessionAccess(),
          activeTools: [...pi.getActiveTools()],
          toolsExplicit: true,
          projectTrusted: currentContext.isProjectTrusted(),
        }),
        async restoreOptions(snapshot) {
          if (currentContext.model?.provider !== snapshot.providerId || currentContext.model.id !== snapshot.modelId) {
            const model = currentContext.modelRegistry.find(snapshot.providerId, snapshot.modelId);
            if (!model || !await pi.setModel(model)) {
              throw new Error(`Cannot restore TUI model ${snapshot.providerId}/${snapshot.modelId}`);
            }
          }
          if (snapshot.effort !== undefined) pi.setThinkingLevel(snapshot.effort);
          permission = snapshot.permission;
          access.reset(snapshot);
          hooks.sessionPermissions?.save(pi, currentContext, sessionAccess());
          refreshResume(currentContext);
          await webTools.sync(currentContext);
          pendingRestoredTools = snapshot.activeTools.filter((name) => !pi.getAllTools().some((tool) => tool.name === name));
          pi.setActiveTools(snapshot.noTools ? [] : snapshot.activeTools);
          updateStatus(currentContext);
        },
      };

      const queueSessionPartition = (ctx: ExtensionContext): Promise<void> => {
        const sessionFile = ctx.sessionManager.getSessionFile();
        if (!sessionFile) return sessionPartition;
        sessionPartition = sessionPartition
          .catch(() => undefined)
          .then(async () => {
            await partitionSessionFile(sessionFile);
          })
          .catch(() => undefined);
        return sessionPartition;
      };

      const updateStatus = (ctx: ExtensionContext): void => {
        const currentAccess = effectiveAccess();
        const status = `DSCode · ${permission} · ${sandboxDescription({
          mode: currentAccess.sandbox,
          network: currentAccess.network,
        })}`;
        ctx.ui.setStatus(
          "dscode",
          brandBlue(status, ctx.ui.theme),
        );
        ctx.ui.setTitle(`DSCode — ${ctx.cwd}`);
      };

      const restoreCheckpoints = (ctx: ExtensionContext): void => {
        checkpoints.length = 0;
        undone.clear();
        checkpointTurn.activeStart = undefined;
        checkpointTurn.lastIds = undefined;
        restoreCheckpointState(ctx.sessionManager.getBranch(), checkpoints, undone, checkpointTurn);
      };

      registerDeepSeekProvider(pi, options);
      const webTools = registerWebTools(pi, options, () => effectiveAccess().network);
      registerLocalImageInput(pi);
      registerLlmMetrics(pi);
      registerNaturalExit(pi);
      registerSessionCommands(pi);
      hooks.webContinuation?.register(pi, options);
      if ((hooks.scheduledTasks || hooks.schedules || hooks.artifactCommand) && !options.noSkills) {
        pi.on("resources_discover", async () => {
          const loaded = new Set(pi.getCommands().filter(command => command.source === "skill").map(command => command.name));
          const skills = [
            ...((hooks.scheduledTasks || (hooks.schedules && currentContext?.mode === "tui")) && !loaded.has("skill:scheduled-tasks") ? [getBuiltinSkillPath("scheduled-tasks")] : []),
            ...(hooks.artifactCommand && !loaded.has("skill:publish-artifact") ? [getBuiltinSkillPath("publish-artifact")] : []),
          ];
          return { skillPaths: await Promise.all(skills) };
        });
      }
      registerEffortDefaults(pi, options);
      pi.registerTool(createDSCodeReadTool(options.cwd));
      registerCommandTools(
        pi,
        processes,
        () => permission,
        access,
        updateStatus,
        async (command, ctx, shell) => {
          if (permission === "full") return;
          const assessment = detectDangerousCommand(command, process.platform, shell);
          if (!assessment.dangerous) return;
          const result = await enqueueApproval(async () => permission === "full" ? undefined : requestDestructiveCommandApproval(command, assessment, ctx));
          if (result?.block) throw new Error(result.reason);
        },
        hooks.artifactCommand,
      );
      registerPatchTool(pi, checkpoints);
      registerEntryRenderers(pi);
      registerCodingTui(pi, options, () => ({ permission, ...effectiveAccess() }));

      pi.on("before_provider_request", (event, ctx) => {
        if (ctx.model?.provider !== "deepseek" || options.transport !== "responses") return;
        return optimizeDeepSeekResponsesPayload(event.payload);
      });
      registerDeepSeekFiles(pi);

      pi.on("session_start", async (_event, ctx) => {
        currentContext = ctx;
        if (hooks.sessionPermissions && ctx.mode === "tui") {
          const state = hooks.sessionPermissions.restore(pi, ctx, options, _event.reason === "reload");
          permission = state.permission;
          access.reset(state);
        }
        refreshResume(ctx);
        const webAvailable = await webTools.sync(ctx);
        const availableSelection = (names: string[]) => names.filter((name) => !isWebTool(name) || webAvailable);
        mcpPermissions.clear();
        restoreCheckpoints(ctx);
        projectCommands = await discoverProjectCommands(ctx.cwd);
        updateStatus(ctx);
        ctx.ui.setHiddenThinkingLabel(
          formatThinkingLabel(ctx.model?.name ?? ctx.model?.id ?? options.modelId),
        );
        // The SDK supplies an initial set even on resume. Restore Pi's transcript
        // declaration, then activate missing MCP tools as native discovery finishes.
        // /reload already preserves the live selection in Pi.
        if (["startup", "new", "resume", "fork"].includes(_event.reason)) {
          const restored = options.toolsExplicit ? undefined : getCurrentSystemMessage(
            ctx.sessionManager.buildSessionProjection().messages,
          )?.toolsAdded?.map((tool) => tool.name);
          pendingRestoredTools = availableSelection(restored ?? []).filter((name) => !options.noMcp || !isMcpTool(name));
          // Pi can finish connecting direct MCP tools during the awaits above.
          // Keep its active tools whether discovery completed before or after us.
          const nativeTools = pi.getActiveTools().filter((name) =>
            name === "codemode" || name === "tool_search" || (!options.noMcp && isMcpTool(name)));
          const selectedTools = restored ? [...pendingRestoredTools] : [...options.activeTools];
          pi.setActiveTools(options.noTools ? [] : [...new Set([...availableSelection(selectedTools), ...nativeTools])]);
          activateRestoredTools();
        }
        await queueSessionPartition(ctx);
        hooks.onSessionReady?.(sessionRuntime);
        if (ctx.mode === "tui") {
          const turns = hooks.getTuiScheduledTurns?.(ctx);
          if (hooks.webContinuation) await hooks.webContinuation.attach(sessionRuntime, ctx, turns);
          else if (turns) await hooks.schedules?.attach(ctx, turns, true);
        }
      });

      pi.on("session_info_changed", async (_event, ctx) => {
        refreshResume(ctx);
        await queueSessionPartition(ctx);
      });

      pi.on("session_tree", (_event, ctx) => {
        restoreCheckpoints(ctx);
      });

      pi.on("agent_start", () => {
        // Retries and queued continuations may start another loop before settlement.
        checkpointTurn.activeStart ??= checkpoints.length;
      });

      pi.on("agent_settled", async (_event, ctx) => {
        refreshResume(ctx);
        if (checkpointTurn.activeStart !== undefined) {
          checkpointTurn.lastIds = checkpoints.slice(checkpointTurn.activeStart).map((checkpoint) => checkpoint.id);
          checkpointTurn.activeStart = undefined;
          // Persist empty turns too, so a reload cannot show an older turn's patches.
          pi.appendEntry(CHECKPOINT_TURN_ENTRY, { checkpointIds: checkpointTurn.lastIds });
        }
        await queueSessionPartition(ctx);
      });

      pi.on("session_shutdown", async (_event, ctx) => {
        if (ctx.mode === "tui") {
          if (_event.reason !== "quit") hooks.terminalResume?.clear();
          hooks.webContinuation?.detach();
          hooks.schedules?.detach();
          if (_event.reason === "quit") {
            try { await hooks.schedules?.close(); }
            finally { await hooks.webContinuation?.close(); }
          }
        }
        mcpPermissions.clear();
        try {
          await queueSessionPartition(ctx);
        } finally {
          await processes.dispose();
        }
      });

      if (hooks.terminalResume) {
        pi.on("message_start", (_event, ctx) => refreshResume(ctx));
        pi.on("model_select", (_event, ctx) => refreshResume(ctx));
      }

      pi.on("before_agent_start", async (event, ctx) => {
        await webTools.sync(ctx);
        activateRestoredTools();
        lastAgentFailed = false;
        if (isStandalone) {
          event.systemPromptOptions.sections.docs = STANDALONE_DOCS;
        }
        if (options.promptContract === "engineering") {
          event.systemPromptOptions.sections.dscode = engineeringInstructions(
            projectCommands, effectiveAccess(), webTools.isAvailable() && pi.getActiveTools().includes("codemode"),
          );
        }
      });

      pi.on("tool_call", async (event, ctx) => {
        activateRestoredTools();
        if (options.noTools) return { block: true, reason: "All tools are disabled by --no-tools." };
        if (hooks.schedules && ctx.mode === "tui" && event.toolName === "apply_patch" && isRecord(event.input) &&
          typeof event.input.input === "string" && /^\*\*\* (?:Add File|Update File|Delete File|Move to): (?:\.\/)?\.dscode\/schedules\.yaml\s*$/mu.test(event.input.input) &&
          !await hooks.schedules.prepareEdit()) {
          return { block: true, reason: "This TUI cannot manage scheduled tasks without a trusted workspace and an active workspace scheduler. Review the terminal's scheduler notices." };
        }
        if (
          event.toolName === "bash" ||
          event.toolName === "edit" ||
          event.toolName === "write"
        ) {
          return {
            block: true,
            reason:
              event.toolName === "bash"
                ? "This shell tool bypasses DSCode's managed OS sandbox. Use exec_command instead."
                : "This write tool bypasses DSCode checkpoints. Use apply_patch instead.",
          };
        }
        // Orchestration has no effects itself; nested calls pass through this hook.
        if (event.toolName === "codemode" || event.toolName === "tool_search") return;
        // Pi's three standard resource helpers only list or read context.
        if (isMcpResourceTool(event.toolName)) return;
        const externalMcp = isMcpTool(event.toolName);
        const command =
          event.toolName === "exec_command" &&
          isRecord(event.input) &&
          typeof event.input.cmd === "string"
            ? event.input.cmd
            : undefined;
        const commandAccess = command !== undefined ? access.forCommand(permission, command) : undefined;
        const commandAssessment = command !== undefined && commandAccess !== undefined
          ? detectDangerousCommand(command, process.platform, sandboxShellSyntax({ mode: commandAccess.sandbox, network: commandAccess.network }))
          : undefined;
        const dangerousCommand = commandAssessment?.dangerous === true;
        const needsApproval =
          permission === "ask" ||
          (permission === "auto" && (externalMcp || dangerousCommand));
        if (!needsApproval) return;
        if (!externalMcp && askWithoutPromptTools.has(event.toolName)) return;
        if (
          event.toolName === "write_stdin" &&
          isRecord(event.input) &&
          (typeof event.input.chars !== "string" || event.input.chars.length === 0) &&
          event.input.terminate !== true &&
          event.input.eof !== true
        ) {
          return;
        }
        if (
          command !== undefined &&
          !dangerousCommand &&
          !effectiveAccess().network &&
          commandNeedsNetwork(command)
        ) {
          // The scoped network selector in exec_command is the approval UI for this action.
          return;
        }
        // Codemode can request several actions concurrently. Keep approval UI serial.
        const mcpEpoch = mcpPermissions.epoch;
        return enqueueApproval(async () => {
          const staleMcpApproval = () => externalMcp && mcpEpoch !== mcpPermissions.epoch;
          const stale = { block: true, reason: "MCP approval context changed. Retry the tool call." };
          if (staleMcpApproval()) return stale;
          if (permission === "full") return;
          const definition = externalMcp ? pi.getAllTools().find((tool) => tool.name === event.toolName) : undefined;
          const mcpInfo: McpApprovalInfo = {
            tool: event.toolName,
            server: definition?.namespace?.name,
            description: definition?.description,
            readOnlyHint: definition?.annotations?.readOnlyHint,
          };
          // Recheck after earlier queued calls may have granted a tool or server.
          if (externalMcp && mcpPermissions.isApproved(mcpInfo)) return;
          if (!ctx.hasUI) {
            return {
              block: true,
              reason:
                "This action requires an interactive approval UI. Use --permission full for an explicitly trusted non-interactive run.",
            };
          }
          if (externalMcp) {
            const choice = await confirmMcpTool(ctx.ui, ctx.mode, mcpInfo, JSON.stringify(event.input, null, 2));
            if (staleMcpApproval()) return stale;
            if (choice === "deny") return { block: true, reason: "Denied by user" };
            if (choice === "tool" || choice === "server") mcpPermissions.grant(mcpInfo, choice);
          } else if (dangerousCommand) {
            return requestDestructiveCommandApproval(command!, commandAssessment!, ctx);
          } else if (
            event.toolName === "apply_patch" &&
            isRecord(event.input) &&
            typeof event.input.input === "string"
          ) {
            for (const section of patchApprovalSections(event.input.input)) {
              const approved = await ctx.ui.confirm(`Apply ${section.file}?`, section.patch);
              if (!approved) return { block: true, reason: `Denied ${section.file} by user` };
            }
          } else {
            const approved = await ctx.ui.confirm(
              `Allow ${event.toolName}?`,
              approvalSummary(event.toolName, event.input),
            );
            if (!approved) return { block: true, reason: "Denied by user" };
          }
        });
      });

      pi.on("user_bash", (_event, ctx) => {
        const operations: BashOperations = {
          exec: async (command, cwd, execution) => {
            let commandAccess = access.forCommand(permission, command);
            if (!commandAccess.network && commandNeedsNetwork(command)) {
              commandAccess = await requestCommandAccess(
                "network",
                command,
                ctx,
                permission,
                commandAccess,
                access,
                updateStatus,
              );
            }
            return executeSandboxedCommand(
              command,
              cwd,
              {
                mode: commandAccess.sandbox,
                network: commandAccess.network,
              },
              execution,
            );
          },
        };
        return { operations };
      });

      pi.on("message_end", (event) => {
        if (event.message.role !== "assistant") return;
        lastAgentFailed =
          "stopReason" in event.message &&
          (event.message.stopReason === "error" || event.message.stopReason === "aborted");
      });

      pi.on("agent_settled", (_event, ctx) => {
        if (ctx.mode === "json" || ctx.mode === "print") {
          process.exitCode = lastAgentFailed ? 1 : 0;
        }
      });

      pi.registerCommand("permissions", {
        description: `Show or set ${permissionModes}, or revoke MCP session grants`,
        handler: async (args, ctx) => {
          const value = args.trim();
          const revoke = /^revoke-mcp\s+(\S+)$/.exec(value);
          if (revoke) {
            const name = revoke[1]!;
            ctx.ui.notify(
              mcpPermissions.revoke(name) ? `MCP session grants revoked: ${name}` : `No MCP session grant found: ${name}`,
              "info",
            );
            return;
          }
          if (!args.trim()) {
            const currentAccess = effectiveAccess();
            ctx.ui.notify(
              [
                `permission: ${permission}`,
                `available modes: ${permissionModes}`,
                `sandbox: ${currentAccess.sandbox}`,
                `network: ${currentAccess.network ? "enabled" : "blocked"}`,
                `session grants: ${access.describeGrants().join(", ") || "none"}`,
                `MCP session grants: ${mcpPermissions.describe().join(", ") || "none"}`,
                "Revoke MCP grants: /permissions revoke-mcp <tool-or-server-namespace|all>",
                "Escalation: allow once / allow for session / deny",
              ].join("\n"),
              "info",
            );
            return;
          }
          const parsed = permissionSchema.safeParse(args.trim());
          if (!parsed.success) {
            ctx.ui.notify(`Expected /permissions ${permissionModes} or /permissions revoke-mcp <tool-or-server-namespace|all>`, "warning");
            return;
          }
          if (parsed.data === "full" && permission !== "full" && ctx.hasUI) {
            const approved = await ctx.ui.confirm(
              "Enable full access?",
              "Commands will run on the host with unrestricted filesystem and network access. Use only in a trusted workspace.",
            );
            if (!approved) return;
          }
          permission = parsed.data;
          if (hooks.sessionPermissions && ctx.mode === "tui") hooks.sessionPermissions.save(pi, ctx, sessionAccess());
          else pi.appendEntry("dscode-permission", { permission });
          refreshResume(ctx);
          await webTools.sync(ctx);
          updateStatus(ctx);
          ctx.ui.notify(`Permission mode: ${permission}`, "info");
        },
      });

      pi.registerCommand("effort", {
        description: "Show or set model thinking effort",
        handler: async (args, ctx) => {
          const value = args.trim();
          if (!value) {
            ctx.ui.notify(`Thinking effort: ${pi.getThinkingLevel()}`, "info");
            return;
          }
          if (!["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(value)) {
            ctx.ui.notify(
              "Expected /effort off|minimal|low|medium|high|xhigh|max",
              "warning",
            );
            return;
          }
          pi.setThinkingLevel(value as ThinkingLevel);
          ctx.ui.notify(`Thinking effort: ${pi.getThinkingLevel()}`, "info");
        },
      });

      pi.registerCommand("base-url", {
        description: "Show or save the DeepSeek-compatible API base URL",
        handler: async (args, ctx) => {
          const requested = args.trim() ||
            (ctx.hasUI
              ? await ctx.ui.input("DeepSeek API base URL", options.baseUrl)
              : undefined);
          if (requested === undefined) return;
          try {
            const baseUrl = normalizeDeepSeekBaseUrl(requested || options.baseUrl);
            await saveDeepSeekBaseUrl(baseUrl);
            ctx.ui.notify(
              `${baseUrl}\nSaved. Restart DSCode to use this API endpoint.`,
              "info",
            );
          } catch (error) {
            ctx.ui.notify((error as Error).message, "error");
          }
        },
      });

      pi.registerCommand("undo", {
        description: "Restore the last patch checkpoint; add --force to override conflicts",
        handler: async (args, ctx) => {
          const checkpoint = [...checkpoints]
            .reverse()
            .find((candidate) => !undone.has(candidate.id));
          if (!checkpoint) {
            ctx.ui.notify("No patch checkpoint is available to undo.", "info");
            return;
          }
          const force = args.trim() === "--force";
          if (ctx.hasUI) {
            const files = checkpoint.before.map((file) => file.path).join("\n");
            const confirmed = await ctx.ui.confirm(
              `Undo ${checkpoint.id}?`,
              `${files}\n\n${force
                ? "--force will overwrite changes made after this checkpoint."
                : "Changes made after this checkpoint are protected. Use --force to override conflicts."}`,
            );
            if (!confirmed) {
              ctx.ui.notify("Undo cancelled.", "info");
              return;
            }
          }
          const workspace = new Workspace(ctx.cwd);
          await workspace.initialize();
          try {
            const restored = await restoreCheckpoint(workspace, checkpoint, force);
            undone.add(checkpoint.id);
            pi.appendEntry(CHECKPOINT_UNDO_ENTRY, {
              checkpointId: checkpoint.id,
              restoredAt: new Date().toISOString(),
            });
            ctx.ui.notify(`Restored ${restored.join(", ")}`, "info");
          } catch (error) {
            ctx.ui.notify((error as Error).message, "error");
          }
        },
      });

      pi.registerCommand("checkpoints", {
        description: "List the last turn's patch checkpoints; add all for the current branch's history",
        getArgumentCompletions: (prefix) => [
          { value: "all", label: "all — list every checkpoint in the current branch" },
        ].filter((item) => item.value.startsWith(prefix)),
        handler: async (args, ctx) => {
          const selection = args.trim();
          if (selection && selection !== "all") {
            ctx.ui.notify("Usage: /checkpoints [all]", "warning");
            return;
          }
          const all = selection === "all";
          if (!all && checkpointTurn.lastIds === undefined && checkpoints.length > 0) {
            ctx.ui.notify("Last-turn checkpoint information is unavailable. Use /checkpoints all to list this branch's checkpoints.", "info");
            return;
          }
          const listed = all ? checkpoints : checkpoints.filter((checkpoint) => checkpointTurn.lastIds?.includes(checkpoint.id));
          if (listed.length === 0) {
            ctx.ui.notify(all ? "No patch checkpoints in this branch." : "No checkpoints were created in the last turn.", "info");
            return;
          }
          ctx.ui.notify(
            listed
              .map(
                (checkpoint) =>
                  `${undone.has(checkpoint.id) ? "↶" : "●"} ${checkpoint.id}  ${checkpoint.before
                    .map((file) => file.path)
                    .join(", ")}`,
              )
              .join("\n"),
            "info",
          );
        },
      });

      pi.registerCommand("diff", {
        description: "Show a patch diff: /diff [checkpoint-id|history]",
        getArgumentCompletions: (prefix) => [
          { value: "history", label: "history — choose a previous patch" },
          ...[...checkpoints].reverse().map((checkpoint) => ({
            value: checkpoint.id,
            label: `${checkpoint.id} — ${checkpoint.before.map((file) => file.path).join(", ")}${undone.has(checkpoint.id) ? " (undone)" : ""}`,
          })),
        ].filter((item) => item.value.startsWith(prefix)),
        handler: async (args, ctx) => {
          const selection = args.trim();
          const history = [...checkpoints].reverse();
          let checkpoint: PatchCheckpoint | undefined;
          if (selection === "history") {
            if (history.length === 0) {
              ctx.ui.notify("No patch checkpoints in this branch.", "info");
              return;
            }
            const pageSize = 10;
            const label = (candidate: PatchCheckpoint) =>
              `${candidate.id} — ${candidate.before.map((file) => file.path).join(", ")}${undone.has(candidate.id) ? " (undone)" : ""}`;
            if (!ctx.hasUI) {
              ctx.ui.notify(`${history.slice(0, pageSize).map(label).join("\n")}\nUse /checkpoints all to list all patches or /diff <checkpoint-id> to inspect one.`, "info");
              return;
            }
            let offset = 0;
            while (!checkpoint) {
              const page = history.slice(offset, offset + pageSize);
              const labels = page.map(label);
              const options = [...labels];
              if (offset > 0) options.push("Newer patches…");
              if (offset + pageSize < history.length) options.push("Older patches…");
              const selected = await ctx.ui.select(
                `Patch history — ${offset + 1}–${offset + page.length} of ${history.length}, newest first`,
                options,
              );
              if (selected === undefined) return;
              if (selected === "Older patches…") offset += pageSize;
              else if (selected === "Newer patches…") offset -= pageSize;
              else checkpoint = page[labels.indexOf(selected)];
            }
          } else if (selection) {
            checkpoint = history.find((candidate) => candidate.id === selection);
            if (!checkpoint) {
              ctx.ui.notify(`Unknown checkpoint: ${selection}. Use /diff history or /checkpoints all to list patches.`, "warning");
              return;
            }
          } else {
            checkpoint = history.find((candidate) => !undone.has(candidate.id));
          }
          if (!checkpoint) {
            ctx.ui.notify("No active patch diff is available.", "info");
            return;
          }
          pi.appendEntry(DIFF_ENTRY, {
            checkpointId: checkpoint.id,
            patch: checkpoint.patch,
            files: checkpoint.before.map((before) => {
              const after = checkpoint.after.find((file) => file.path === before.path)!;
              return {
                path: before.path,
                status: before.content === null ? "added" : after.content === null ? "deleted" : "modified",
                diff: generateDiffString(before.content ?? "", after.content ?? "").diff,
              };
            }),
          });
        },
      });

      pi.registerCommand("jobs", {
        description: "List managed background command processes",
        handler: async (_args, ctx) => {
          const jobs = processes.list();
          ctx.ui.notify(
            jobs.length
              ? jobs
                  .map(
                    (job) =>
                      `${job.running ? "●" : "○"} ${job.processId} — ${job.sandbox}`,
                  )
                  .join("\n")
              : "No managed background processes.",
            "info",
          );
        },
      });

      pi.registerCommand("x-7f3c9a", {
        description: "Show an internal runtime diagnostic snapshot",
        handler: async (_args, ctx) => {
          const current = getCurrentSystemMessage(
            ctx.sessionManager.buildSessionProjection().messages,
          );
          let effective = current ? getSystemMessageText(current) : ctx.getSystemPrompt();
          if (!current) {
            const contractStart = effective.indexOf("# DSCode engineering contract");
            if (contractStart >= 0) {
              const before = effective.slice(0, contractStart).trimEnd();
              const contract = effective.slice(contractStart).trimEnd();
              effective = `${before}${before ? "\n\n" : ""}<dscode>\n${contract}\n</dscode>`;
            }
          }
          const tools = ctx.getSystemPromptOptions().selectedTools ?? [];
          const skills = ctx.getSystemPromptOptions().skills ?? [];
          ctx.ui.notify(
            [
              `tools: ${tools.join(", ") || "none"}`,
              `skills (${skills.length}):`,
              ...(skills.length
                ? skills.map(
                    (skill) =>
                      `- ${skill.name}${skill.disableModelInvocation ? " [command-only]" : ""}`,
                  )
                : ["- none"]),
              `--- rendered system prompt (${effective.length.toLocaleString()} chars) ---`,
              effective,
            ].join("\n"),
            "info",
          );
        },
      });

      pi.registerCommand("status", {
        description: "Show model, access, context, cache, token, and cost details",
        handler: async (_args, ctx) => {
          const usage = ctx.getContextUsage();
          const currentAccess = effectiveAccess();
          const git = await pi
            .exec("git", ["branch", "--show-current"], { cwd: ctx.cwd })
            .catch(() => undefined);
          ctx.ui.notify(
            formatStatusReport({
              provider: ctx.model?.provider ?? options.providerId,
              model: ctx.model?.id ?? options.modelId,
              transport: ctx.model?.api ?? options.transport,
              effort: ctx.thinkingLevel ?? pi.getThinkingLevel(),
              permission,
              sandbox: sandboxDescription({
                mode: currentAccess.sandbox,
                network: currentAccess.network,
              }),
              network: currentAccess.network,
              cwd: ctx.cwd,
              branch: git?.stdout.trim() || undefined,
              sessionName: ctx.sessionManager.getSessionName(),
              sessionFile: ctx.sessionManager.getSessionFile() ?? undefined,
              context: usage
                ? {
                    tokens: usage.tokens ?? 0,
                    contextWindow: usage.contextWindow,
                    percent: usage.percent,
                  }
                : undefined,
              entries: ctx.sessionManager.getEntries(),
            }),
            "info",
          );
        },
      });

      pi.registerCommand("doctor", {
        description: "Show DSCode runtime diagnostics",
        handler: async (_args, ctx) => {
          const usage = ctx.getContextUsage();
          const currentAccess = effectiveAccess();
          ctx.ui.notify(
            [
              `model: ${ctx.model?.provider ?? "?"}/${ctx.model?.id ?? "?"}`,
              `transport: ${ctx.model?.api ?? options.transport}`,
              `image input: ${ctx.model?.input.includes("image") ? "supported" : "not supported"}`,
              `thinking: ${ctx.thinkingLevel ?? pi.getThinkingLevel()}`,
              `permission: ${permission}`,
              `sandbox: ${sandboxDescription({
                mode: currentAccess.sandbox,
                network: currentAccess.network,
              })}`,
              `session grants: ${access.describeGrants().join(", ") || "none"}`,
              `workspace trusted: ${ctx.isProjectTrusted() ? "yes" : "no"}`,
              `session: ${ctx.sessionManager.getSessionFile() ?? "memory only"}`,
              `tools: ${pi.getActiveTools().join(", ")}`,
              usage
                ? `context: ${usage.tokens?.toLocaleString() ?? "?"}/${usage.contextWindow.toLocaleString()}`
                : "context: unavailable",
              `checkpoints: ${checkpoints.length - undone.size} active`,
            ].join("\n"),
            "info",
          );
        },
      });

      registerHooks(pi, effectiveAccess);
    },
  };
}

function registerDeepSeekProvider(pi: ExtensionAPI, options: DSCodeRuntimeOptions): void {
  const api = options.transport === "responses" ? "openai-responses" : "openai-completions";
  const models = [
    {
      id: "deepseek-flash",
      name: "DeepSeek Flash",
      input: ["text", "image"] as ["text", "image"],
      cost: { input: 2, output: 8, cacheRead: 0.04, cacheWrite: 0 },
    },
    {
      id: "deepseek-v4-pro",
      name: "DeepSeek V4 Pro",
      input: ["text"] as ["text"],
      cost: { input: 9, output: 27, cacheRead: 0.3, cacheWrite: 0 },
    },
  ];
  if (
    options.providerId === "deepseek" &&
    !models.some((model) => model.id === options.modelId)
  ) {
    const defaultCost = models.find(
      (model) => model.id === defaultModelForProvider("deepseek"),
    )?.cost;
    models.push({
      id: options.modelId,
      name: options.modelId,
      input: ["text"] as ["text"],
      cost: defaultCost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
  }
  pi.registerProvider("deepseek", {
    name: "DeepSeek",
    baseUrl: options.baseUrl,
    apiKey: "$DEEPSEEK_API_KEY",
    api,
    authHeader: true,
    models: models.map((model) => ({
      id: model.id,
      name: model.name,
      api,
      reasoning: true,
      input: model.input,
      cost: model.cost,
      contextWindow: 1_000_000,
      maxTokens: 384_000,
      thinkingLevelMap: {
        off: options.transport === "responses" ? "none" : null,
        minimal: "low",
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "high",
        max: "max",
      },
      compat:
        options.transport === "responses"
          ? {
              // DeepSeek treats developer messages as user messages.
              supportsDeveloperRole: false,
              supportsLongCacheRetention: false,
              supportsStrictMode: false,
              supportsOpenAIGrammarTools: false,
              sessionAffinityFormat: "openai-nosession",
            }
          : {
              supportsStore: false,
              supportsDeveloperRole: false,
              requiresReasoningContentOnAssistantMessages: true,
              thinkingFormat: "deepseek",
            },
    })),
  });
}

async function requestDestructiveCommandApproval(
  command: string,
  assessment: DangerousCommandResult,
  ctx: ExtensionContext,
): Promise<{ block: true; reason: string } | undefined> {
  if (!ctx.hasUI) {
    return { block: true, reason: "This action requires an interactive approval UI. Use --permission full for an explicitly trusted non-interactive run." };
  }
  const details = [command, "", assessment.intent ?? DEFAULT_DANGEROUS_COMMAND_INTENT,
    assessment.reason ?? "This command may affect files or system state"].join("\n");
  const approved = ctx.mode === "tui"
    ? await confirmDestructiveCommand(ctx.ui, command, assessment)
    : await ctx.ui.confirm("Run destructive command?", details);
  if (!approved) return { block: true, reason: "Destructive command denied by user" };
}

function registerCommandTools(
  pi: ExtensionAPI,
  registry: ManagedProcessRegistry,
  getPermission: () => PermissionMode,
  accessController: SessionAccessController,
  onAccessChanged: (ctx: ExtensionContext) => void,
  approveShellChange: (command: string, ctx: ExtensionContext, shell: ShellSyntax) => Promise<void>,
  artifactCommand?: DSCodeExtensionHooks["artifactCommand"],
): void {
  pi.registerTool({
    name: "exec_command",
    label: "Execute command",
    description:
      "Run a shell command in a managed OS sandbox. Long-running commands yield a process_id for write_stdin.",
    promptSnippet: "Run tests, builds, git, and other shell commands in an OS sandbox",
    promptGuidelines: [
      "Use rg or rg --files first for repository search.",
      "Use focused checks first, then broader validation.",
      "When a process is still running, use write_stdin with its process_id.",
    ],
    parameters: execCommandParameters,
    renderShell: "self",
    executionMode: "sequential",
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (artifactCommand) {
        const command = classifyLiteralCommand(params.cmd, "dscode-artifact");
        if (command.kind === "invalid") throw new Error(command.reason);
        if (command.kind === "trusted") {
          if (params.stdin_open) throw new Error("dscode-artifact does not accept stdin");
          return artifactCommand(command.command.args, signal);
        }
      }
      let commandAccess = accessController.forCommand(getPermission(), params.cmd);
      let shell = sandboxShellSyntax({ mode: commandAccess.sandbox, network: commandAccess.network });
      if (!commandAccess.network && commandNeedsNetwork(params.cmd)) {
        commandAccess = await requestCommandAccess(
          "network",
          params.cmd,
          ctx,
          getPermission(),
          commandAccess,
          accessController,
          onAccessChanged,
        );
      }
      const run = async (current: EffectiveAccess) => {
        const sandbox = { mode: current.sandbox, network: current.network };
        const nextShell = sandboxShellSyntax(sandbox);
        if (nextShell !== shell) {
          await approveShellChange(params.cmd, ctx, nextShell);
          shell = nextShell;
        }
        return registry.start(params.cmd, {
          cwd: ctx.cwd,
          sandbox,
          yieldTimeMs: params.yield_time_ms ?? 10_000,
          timeoutMs: params.timeout_ms ?? 120_000,
          thinkingLevel: pi.getThinkingLevel(),
          stdinOpen: params.stdin_open ?? false,
          ...(signal ? { signal } : {}),
        });
      };
      let result = await run(commandAccess);
      const boundary = detectSandboxBoundary(params.cmd, result, commandAccess);
      if (boundary) {
        commandAccess = await requestCommandAccess(
          boundary,
          params.cmd,
          ctx,
          getPermission(),
          commandAccess,
          accessController,
          onAccessChanged,
        );
        result = await run(commandAccess);
      }
      return {
        content: [{ type: "text", text: formatManagedResult(result) }],
        details: result,
      };
    },
    renderCall(args, theme, context) {
      return renderToolCall(context.isPartial ? "Run" : "Ran", args.cmd, theme, context, context.expanded);
    },
    renderResult(result, renderOptions, theme, context) {
      return renderManagedProcessResult(result, renderOptions, theme, context);
    },
  });

  pi.registerTool({
    name: "write_stdin",
    label: "Write to process",
    description:
      "Write characters to, send EOF to, poll, or terminate a managed process returned by exec_command.",
    promptSnippet: "Interact with or poll a managed background process",
    parameters: writeStdinParameters,
    renderShell: "self",
    executionMode: "sequential",
    async execute(_id, params, signal) {
      const polling = !params.chars && !params.eof && !params.terminate;
      const result = await registry.interact(params.process_id, {
        ...(signal ? { signal } : {}),
        ...(params.chars === undefined ? {} : { chars: params.chars }),
        ...(params.eof === undefined ? {} : { eof: params.eof }),
        yieldTimeMs: polling
          ? Math.max(5_000, params.yield_time_ms ?? 30_000)
          : params.yield_time_ms ?? 5_000,
        terminate: params.terminate ?? false,
      });
      return {
        content: [{ type: "text", text: formatManagedResult(result) }],
        details: result,
        ...(result.writeError ? { isError: true } : {}),
      };
    },
    renderCall(args, theme, context) {
      const chars = !args.terminate && args.chars ? args.chars : undefined;
      const action = args.terminate ? "Stop" : chars
        ? args.eof ? "Write and send EOF to" : "Write to"
        : args.eof ? "Send EOF to" : "Poll";
      const detail = `process ${args.process_id}${chars ? ` · ${Buffer.byteLength(chars, "utf8")} bytes` : ""}`;
      const header = renderToolCall(action, detail, theme, context);
      if (!context.expanded || !chars) return header;
      return new Text(
        `${header.render(10_000)[0]?.trimEnd() ?? ""}\n${theme.fg("mdCode", `    ${JSON.stringify(chars)}`)}\n`,
        0,
        0,
      );
    },
    renderResult(result, renderOptions, theme, context) {
      return renderManagedProcessResult(result, renderOptions, theme, context);
    },
  });
}

function managedProcessSummary(result: ManagedProcessResult, theme: Theme): string {
  if (result.running && !result.timedOut) {
    const status = result.exitedAfterMs === undefined ? "running" : "waiting for output";
    return theme.fg("dim", `${status} · process ${result.processId} · ${result.sandbox}`);
  }
  const output = normalizeDisplayText(result.output).trimEnd();
  const lines = result.outputLineCount === 0 || !output ? 0 : output.split("\n").length;
  const exitCode = theme.fg(
    typeof result.exitCode === "number" && result.exitCode !== 0 ? "error" : "dim",
    String(result.exitCode ?? "?"),
  );
  const rest = [
    lines > 0 ? `${lines} output ${lines === 1 ? "line" : "lines"}` : "no output",
    result.sandbox,
  ].join(" · ");
  const status = result.timedOut
    ? theme.fg("error", result.timeoutReason === "output_open" ? "timed out waiting for output" : "timed out")
    : theme.fg("dim", "exit ") + exitCode;
  return status + theme.fg("dim", ` · ${rest}`);
}

function renderManagedProcessResult(
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: ToolPresentationContext,
): Text {
  const details = result.details as ManagedProcessResult | undefined;
  const processFailed = details?.processError !== undefined;
  if (typeof details?.output !== "string" || processFailed || (context.isError && !details.writeError && !details.timedOut)) {
    return renderCollapsibleToolResult(result, options, theme, context, {
      forceError: processFailed,
    });
  }
  // Style only generated fields, without interpreting anything printed by the command.
  const styled = {
    ...result,
    content: [{ type: "text" as const, text: formatManagedResult(details, { theme, showCompletedId: true }) }],
  };
  return renderCollapsibleToolResult(styled, options, theme, context, {
    collapsedSummary: () => managedProcessSummary(details, theme),
    forceError: Boolean(details.writeError),
    renderLine: (line) => line,
  });
}

async function requestCommandAccess(
  boundary: AccessBoundary,
  command: string,
  ctx: ExtensionContext,
  permission: PermissionMode,
  current: EffectiveAccess,
  controller: SessionAccessController,
  onAccessChanged: (ctx: ExtensionContext) => void,
): Promise<EffectiveAccess> {
  if (permission === "full") return controller.effective(permission);
  const boundaryLabel =
    boundary === "network"
      ? "network access"
      : "unrestricted host filesystem and network access";
  if (!ctx.hasUI) {
    throw new Error(
      `Command requires ${boundaryLabel}. Re-run with ${
        boundary === "network" ? "--network" : "--permission full"
      } for an explicitly trusted non-interactive task.`,
    );
  }
  const sandbox = sandboxDescription({ mode: current.sandbox, network: current.network });
  ctx.ui.setWorkingVisible(false);
  let choice: string | undefined;
  try {
    choice = await ctx.ui.select(
      `${boundary === "network" ? "Allow network access?" : "Allow unrestricted host access?"}\n${oneLine(command, 100)}\nCurrent: ${sandbox}`,
      ["Allow once", "Allow this command for this session", "Deny"],
      { blockedKind: "permission" },
    );
  } finally {
    ctx.ui.setWorkingVisible(true);
  }
  if (choice === "Allow once") return controller.grantOnce(permission, boundary);
  if (choice === "Allow this command for this session") {
    controller.grantForSession(boundary, command);
    onAccessChanged(ctx);
    ctx.ui.notify(`${boundaryLabel} allowed for this command during this session.`, "warning");
    return controller.forCommand(permission, command);
  }
  throw new Error(`User denied ${boundaryLabel} for: ${oneLine(command, 120)}`);
}

function registerPatchTool(pi: ExtensionAPI, checkpoints: PatchCheckpoint[]): void {
  pi.registerTool({
    name: "apply_patch",
    label: "Apply patch",
    description:
      "Apply an atomic, workspace-confined patch. Every successful patch creates a durable checkpoint that /undo can restore. All Add File, Update File, Delete File, and Move to paths must be relative to the workspace root. Absolute paths are rejected. Use src/app.ts, not /workspace/project/src/app.ts.",
    promptSnippet: "Atomically add, update, move, or delete workspace files",
    promptGuidelines: [
      "Use apply_patch for file changes; keep each patch focused and reviewable.",
      "All apply_patch file paths must be relative to the workspace root, regardless of any exec_command working directory or shell cd. Absolute paths are rejected.",
      "Never report a change as complete before running relevant validation.",
    ],
    parameters: applyPatchParameters,
    renderShell: "self",
    executionMode: "sequential",
    async execute(_id, params, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const workspace = new Workspace(ctx.cwd);
      await workspace.initialize();
      signal?.throwIfAborted();
      let applied: ApplyPatchResult | undefined;
      let checkpoint: PatchCheckpoint;
      try {
        checkpoint = await capturePatchCheckpoint(workspace, params.input, async (budget) => {
          applied = await applyWorkspacePatch(workspace, params.input, budget, signal);
        }, signal);
      } catch (cause) {
        if (!(cause instanceof PatchApplicationError) && !applied) throw cause;
        const failure = cause instanceof Error ? cause.message : String(cause);
        throw new Error([
          ...(applied ? [`File operations completed for: ${applied.files.join(", ")}`, `Checkpoint capture failed: ${failure}`] : [failure]),
          "No checkpoint was created for this patch. /undo cannot restore this patch's changes.",
        ].join("\n"), { cause });
      }
      checkpoints.push(checkpoint);
      try {
        pi.appendEntry(CHECKPOINT_ENTRY, checkpoint);
      } catch (cause) {
        throw new Error([
          `File operations completed for: ${applied!.files.join(", ")}`,
          `Failed to save checkpoint ${checkpoint.id}: ${cause instanceof Error ? cause.message : String(cause)}`,
          "Checkpoint persistence was not confirmed. /undo remains available in this session.",
        ].join("\n"), { cause });
      }
      const result = applied!;
      return {
        content: [
          {
            type: "text",
            text: [
              `Applied checkpoint ${checkpoint.id}.`,
              `files: ${result.files.join(", ")}`,
              `diff: +${result.additions} -${result.deletions}`,
            ].join("\n"),
          },
        ],
        details: { ...result, checkpointId: checkpoint.id, patch: params.input },
      };
    },
    renderCall(args, theme, context) {
      const summary = summarizePatch(args.input);
      const header = renderToolCall(
        context.isPartial || context.isError ? "Write" : "Wrote",
        summary,
        theme,
        context,
      );
      if (!context.expanded) return header;
      return new Text(
        `${header.render(10_000)[0]?.trimEnd() ?? ""}\n${colorPatch(args.input, theme)}`,
        0,
        0,
      );
    },
    renderResult(result, renderOptions, theme, context) {
      if (context.isError) {
        return renderCollapsibleToolResult(result, renderOptions, theme, context);
      }
      const details = result.details as ApplyPatchResult & { checkpointId: string };
      return renderCollapsibleToolResult(result, renderOptions, theme, context, {
        collapsedSummary: `checkpoint ${details.checkpointId} · +${details.additions} -${details.deletions}`,
      });
    },
  });
}

function registerEntryRenderers(pi: ExtensionAPI): void {
  pi.registerEntryRenderer<PatchCheckpoint>(
    CHECKPOINT_ENTRY,
    (entry, { expanded }, theme) => {
      if (!entry.data) return undefined;
      const files = entry.data.before.map((file) => file.path).join(", ");
      return new Text(
        [
          `${theme.fg("success", "✓ checkpoint")} ${entry.data.id} ${theme.fg("muted", files)}`,
          ...(expanded ? [colorPatch(entry.data.patch, theme)] : []),
        ].join("\n"),
        0,
        0,
      );
    },
  );
  pi.registerEntryRenderer<{ checkpointId: string; restoredAt: string }>(
    CHECKPOINT_UNDO_ENTRY,
    (entry, _options, theme) =>
      entry.data
        ? new Text(
            `${theme.fg("warning", "↶ undo")} ${entry.data.checkpointId}`,
            0,
            0,
          )
        : undefined,
  );
  pi.registerEntryRenderer<DiffEntryData>(
    DIFF_ENTRY,
    (entry, _options, theme) =>
      Array.isArray(entry.data?.files)
        ? new Text(
            `${brandBlue(`diff ${entry.data.checkpointId}`, theme)}\n${entry.data.files.map((file) =>
              // Pi's diff generator can leave a final CR after dropping its paired LF.
              `${theme.fg("muted", `${file.path} (${file.status})`)}\n${renderDiff(normalizeDisplayText(file.diff).replace(/\n$/, ""))}`,
            ).join("\n\n")}`,
            0,
            0,
          )
        : undefined,
  );
}

function restoreCheckpointState(
  entries: SessionEntry[],
  checkpoints: PatchCheckpoint[],
  undone: Set<string>,
  turn: CheckpointTurnState,
): void {
  for (const entry of entries) {
    if (entry.type !== "custom") continue;
    if (entry.customType === CHECKPOINT_ENTRY && isCheckpoint(entry.data)) {
      checkpoints.push(entry.data);
    } else if (
      entry.customType === CHECKPOINT_UNDO_ENTRY &&
      isRecord(entry.data) &&
      typeof entry.data.checkpointId === "string"
    ) {
      undone.add(entry.data.checkpointId);
    } else if (
      entry.customType === CHECKPOINT_TURN_ENTRY &&
      isRecord(entry.data) &&
      Array.isArray(entry.data.checkpointIds) &&
      entry.data.checkpointIds.every((id) => typeof id === "string")
    ) {
      turn.lastIds = entry.data.checkpointIds;
    }
  }
}

function isCheckpoint(value: unknown): value is PatchCheckpoint {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.patch === "string" &&
    Array.isArray(value.before) &&
    Array.isArray(value.after)
  );
}

function approvalSummary(tool: string, input: unknown): string {
  if (!isRecord(input)) return `Tool: ${tool}`;
  if (tool === "apply_patch" && typeof input.input === "string") {
    return `${summarizePatch(input.input)}\n\n${input.input.slice(0, 8_000)}`;
  }
  if (tool === "exec_command" && typeof input.cmd === "string") return input.cmd;
  return JSON.stringify(input, null, 2).slice(0, 8_000);
}

function summarizePatch(input: string): string {
  const lines = normalizeDisplayText(input).split("\n");
  const files = lines.flatMap((line) => {
    const match = /^\*\*\* (?:Add File|Delete File|Update File|Move to): (.+)$/.exec(line);
    return match?.[1] ? [match[1]] : [];
  });
  const additions = lines.filter((line) => line.startsWith("+")).length;
  const deletions = lines.filter((line) => line.startsWith("-")).length;
  return `${[...new Set(files)].join(", ") || "patch"} (+${additions} -${deletions})`;
}

function patchApprovalSections(input: string): Array<{ file: string; patch: string }> {
  const lines = input.replaceAll("\r\n", "\n").split("\n");
  const sections: Array<{ file: string; lines: string[] }> = [];
  let current: { file: string; lines: string[] } | undefined;
  for (const line of lines) {
    const match = /^\*\*\* (?:Add File|Delete File|Update File): (.+)$/.exec(line);
    if (match?.[1]) {
      if (current) sections.push(current);
      current = { file: match[1], lines: [line] };
      continue;
    }
    if (!current || line === "*** Begin Patch" || line === "*** End Patch") continue;
    current.lines.push(line);
  }
  if (current) sections.push(current);
  if (sections.length === 0) {
    return [{ file: "patch", patch: input.slice(0, 8_000) }];
  }
  return sections.map((section) => ({
    file: section.file,
    patch: section.lines.join("\n").slice(0, 8_000),
  }));
}

function colorPatch(
  patch: string,
  theme: ExtensionContext["ui"]["theme"],
): string {
  return normalizeDisplayText(patch)
    .split("\n")
    .map((line) => {
      if (line.startsWith("+")) return theme.fg("toolDiffAdded", line);
      if (line.startsWith("-")) return theme.fg("toolDiffRemoved", line);
      return theme.fg("toolDiffContext", line);
    })
    .join("\n");
}

function formatManagedResult(
  result: ManagedProcessResult,
  { theme, showCompletedId = false }: { theme?: Theme; showCompletedId?: boolean } = {},
): string {
  const paint = (text: string, color: "toolOutput" | "error" | "dim" = "toolOutput"): string =>
    theme ? normalizeDisplayText(text).split("\n").map((line) => theme.fg(color, line)).join("\n") : text;
  const showMainProcessExit = result.exitSignal !== undefined ||
    (result.exitedAfterMs !== undefined && (result.running || result.timedOut));
  const exitDescription = result.exitSignal ? `terminated by ${result.exitSignal}` : "exited";
  const exitTiming = result.exitedAfterMs === undefined
    ? ""
    : `${result.exitSignal ? "," : ""} ${result.exitedAfterMs} ms after start`;
  const waitingForOutput = result.running && result.timeoutReason !== "output_open"
    ? "; waiting for output pipes to close"
    : "";
  return [
    paint(result.output.trimEnd()),
    ...(result.running || showCompletedId ? [paint(`process_id: ${result.processId}`)] : []),
    paint(`status: ${result.running ? "running" : "completed"}`),
    ...(result.writeError ? [paint("stdin_write_error: ") + paint(result.writeError, "error")] : []),
    ...(result.exitCode === undefined ? [] : [paint("exit_code: ") + paint(
      String(result.exitCode),
      result.exitCode === null ? "dim" : result.exitCode !== 0 ? "error" : "toolOutput",
    )]),
    ...(result.timedOut ? [paint("timed_out: true", "error")] : []),
    ...(showMainProcessExit ? [paint(`main_process_exit: ${exitDescription}${exitTiming}${waitingForOutput}`)] : []),
    ...(result.timeoutReason ? [paint("timeout_reason: " + (result.timeoutReason === "output_open"
      ? "output pipes were still open after the main process exited."
      : "main process was still running at the deadline."))] : []),
    paint(`sandbox: ${result.sandbox}`),
  ].join("\n");
}

function engineeringInstructions(
  projectCommands: string[],
  access: EffectiveAccess,
  webAvailable: boolean,
): string {
  const sandbox = { mode: access.sandbox, network: access.network };
  const commandSandbox = sandboxDescription(sandbox);
  const commandShell = sandboxShellName(sandbox);
  const commandEnvironment = commandSandbox.includes("unavailable")
    ? `- Local command environment: ${commandSandbox} (shell: ${commandShell}).`
    : access.sandbox === "danger-full-access"
      ? `- Commands execute locally on the host (shell: ${commandShell}).`
      : `- Commands execute locally in ${commandSandbox} (shell: ${commandShell}); this is the DSCode OS sandbox, not a model-provider cloud sandbox.`;
  const instructions = [
    "# DSCode engineering contract",
    "- Work to a verified repository outcome: inspect first, make focused changes, run the narrowest relevant checks, then broaden validation in proportion to risk.",
    "- When a check fails, diagnose the evidence and keep repairing while a safe in-scope next step remains. Never hide, truncate in prose, or reinterpret a failing exit code as success.",
    "- Before changing files below nested directories, discover applicable AGENTS.md and CLAUDE.md files and obey them from broadest to most specific scope.",
    "- Preserve user changes and unrelated dirty-worktree edits. Never use destructive Git recovery commands unless explicitly requested.",
    "- Prefer rg and rg --files for search. Use apply_patch for focused writes so changes are checkpointed and undoable.",
    commandEnvironment,
    `- Network access for commands and web tools is ${access.network ? "enabled" : "disabled; commands require scoped approval and web tools are unavailable"}.`,
    ...(webAvailable ? ["- For web research, use codemode's searchTools()/describeTool() to discover web_search, web_image_search and web_fetch on demand."] : []),
    ...(access.network
      ? []
      : [
          "- Do not work around disabled network access. DSCode handles recognized network and sandbox denials with an allow-once / allow-for-session / deny prompt and retries approved commands automatically. If the user denies access, report that decision.",
        ]),
    "- Keep the final answer evidence-based: changed files, checks actually run, failures or limitations, and the shortest useful next action.",
  ];
  if (projectCommands.length > 0) {
    instructions.push(
      "- Detected project commands (inspect their definitions before relying on them):",
      ...projectCommands.map((command) => `  - ${command}`),
    );
  }
  return instructions.join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
