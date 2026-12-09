import process from "node:process";
import { parseArgs as parsePiArgs, SessionManager } from "@earendil-works/pi-coding-agent";
import { takeProgramResumeToken } from "@earendil-works/pi-tui";
import pc from "picocolors";
import { ensureFirstRunAuth, runAuthCommand } from "./auth.ts";
import { installDSCodeCredentialStore } from "./credential-store.ts";
import { installDSCodeExecutionFolding } from "./execution-folding.ts";
import { createDSCodeExtension } from "./dscode-extension.ts";
import { applyDSCodeAgentDirArg, getDSCodeSessionsDir, initializeDSCodeHome } from "./home.ts";
import { installPiLoginSecretMask } from "./pi-login-mask.ts";
import { installPiMarkdownCodeBlocks } from "./pi-markdown.ts";
import { createDSCodePiBuiltins, installMcpCredentialGuard } from "./pi-builtins.ts";
import { defaultModelForProvider, parseSupportedProviderId, type SupportedProviderId } from "./providers.ts";
import { parseRuntimeArgs, printDSCodeHelp, type ParsedRuntimeArgs } from "./runtime-options.ts";
import { installDSCodeRuntimeBranding } from "./runtime-branding.ts";
import { ensureDSCodeUiDefaults } from "./ui-defaults.ts";
import { getDSCodeThemePaths } from "./themes.ts";
import { createTerminalResume } from "./terminal-resume.ts";
import { DSCODE_VERSION } from "./version.ts";
import { WebContinuationController, type WebContinuationFactory } from "./web-continuation.ts";
import { InteractiveScheduler } from "./interactive-scheduler.ts";
import { installTuiScheduledTurns } from "./tui-scheduled-turns.ts";
import type { WorkspaceSchedulerFactory } from "./session-port.ts";
import {
  parseWindowsSandboxLifecycleCommand,
  runWindowsSandboxLifecycle,
} from "./windows-sandbox.ts";

export interface DSCodeCliOptions {
  /** Handle distribution-specific commands after the CLI home override is applied. */
  handleCommand?: (args: readonly string[]) => boolean | Promise<boolean>;
  startWebContinuation?: WebContinuationFactory;
  openWorkspaceScheduler?: WorkspaceSchedulerFactory;
}

/** Use Pi's workspace and branch selection rather than guessing from files in the shared sessions directory. */
function applyEmptyContinueDefault(parsed: ParsedRuntimeArgs): void {
  if (parsed.modelPinned) return;
  const pi = parsePiArgs(parsed.piArgs);
  if (!pi.continue || pi.noSession || pi.session || pi.resume || pi.fork || pi.sessionId || pi.models || pi.listModels !== undefined) return;
  const recent = SessionManager.continueRecent(process.cwd(), pi.sessionDir || getDSCodeSessionsDir());
  if (recent.buildSessionContext().messages.length > 0) return;

  parsed.options.providerId = "deepseek";
  parsed.options.modelId = defaultModelForProvider("deepseek");
  parsed.piArgs.unshift("--provider", parsed.options.providerId, "--model", parsed.options.modelId);
  parsed.modelPinned = true;
}

/** Run one DSCode CLI, JSON, or RPC process using the shared runtime. */
export async function runDSCode(rawArgs: string[], cliOptions: DSCodeCliOptions = {}): Promise<void> {
  // Neither Pi nor any child should be able to register its command in our place.
  const resumeToken = takeProgramResumeToken();
  const argv = applyDSCodeAgentDirArg(rawArgs);
  if (cliOptions.handleCommand && await cliOptions.handleCommand(argv)) return;
  const windowsSandboxCommand = parseWindowsSandboxLifecycleCommand(argv);
  if (windowsSandboxCommand) {
    runWindowsSandboxLifecycle(windowsSandboxCommand);
    return;
  }
  if (argv[0] === "mcp") {
    await initializeDSCodeHome();
    await installMcpCredentialGuard();
    const { main } = await import("@earendil-works/pi-coding-agent");
    await main(argv);
    return;
  }
  const parsed = parseRuntimeArgs(argv);
  if (parsed.help) {
    printDSCodeHelp();
    return;
  }
  if (parsed.version) {
    process.stdout.write(`${DSCODE_VERSION}\n`);
    return;
  }
  process.chdir(parsed.options.cwd);
  const agentDirectory = await initializeDSCodeHome();
  process.env.PI_TELEMETRY ??= "0";
  process.env.PI_SKIP_VERSION_CHECK ??= "1";
  await ensureDSCodeUiDefaults(agentDirectory);

  const authCommand = parseAuthCommand(argv);
  if (authCommand) {
    await runAuthCommand(authCommand.command, {
      ...parsed.options,
      providerId: authCommand.providerId ?? parsed.options.providerId,
    });
    return;
  }
  applyEmptyContinueDefault(parsed);
  // Otherwise Pi selects the model and checks the credentials for its actual provider.
  if (parsed.modelPinned) {
    await ensureFirstRunAuth({ providerId: parsed.options.providerId, piArgs: parsed.piArgs });
  }
  installPiLoginSecretMask();
  installPiMarkdownCodeBlocks();
  const terminalResume = createTerminalResume(resumeToken, parsed, agentDirectory);
  installDSCodeRuntimeBranding();
  installDSCodeExecutionFolding();
  await installDSCodeCredentialStore();

  const { main } = await import("@earendil-works/pi-coding-agent");
  const schedules = cliOptions.openWorkspaceScheduler
    ? new InteractiveScheduler(cliOptions.openWorkspaceScheduler, parsePiArgs(parsed.piArgs).projectTrustOverride)
    : undefined;
  const scheduledTurns = schedules ? installTuiScheduledTurns() : undefined;
  const webContinuation = cliOptions.startWebContinuation ? new WebContinuationController(cliOptions.startWebContinuation, schedules) : undefined;
  try {
    await main([...getDSCodeThemePaths().flatMap((themePath) => ["--theme", themePath]), ...parsed.piArgs], {
      extensionFactories: [...await createDSCodePiBuiltins(parsed.options), createDSCodeExtension(parsed.options, {
        ...(terminalResume ? { terminalResume } : {}),
        ...(webContinuation ? { webContinuation } : {}),
        ...(schedules ? { schedules } : {}),
        ...(scheduledTurns ? { getTuiScheduledTurns: scheduledTurns.get } : {}),
      })],
    });
  } finally {
    terminalResume?.stop(false);
    try { await schedules?.close(); }
    finally {
      scheduledTurns?.restore();
      await webContinuation?.close();
    }
  }
}

/** Process-oriented wrapper used by the terminal and bundled RPC entry points. */
export async function runDSCodeProcess(argv: string[], cliOptions: DSCodeCliOptions = {}): Promise<void> {
  try {
    await runDSCode(argv, cliOptions);
  } catch (error) {
    process.stderr.write(`${pc.red("error:")} ${formatDSCodeError(error)}\n`);
    process.exitCode = 1;
  }
}

export function formatDSCodeError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "ZodError") return error.message;
    return error.message;
  }
  return String(error);
}

interface AuthCommand {
  command: "login" | "logout" | "status";
  providerId?: SupportedProviderId;
}

function parseAuthCommand(argv: string[]): AuthCommand | undefined {
  const command = argv[0];
  if (command === "login" || command === "logout") {
    return {
      command,
      ...(argv[1] ? { providerId: parseSupportedProviderId(argv[1]) } : {}),
    };
  }
  if (command === "auth" && argv[1] === "status") {
    return {
      command: "status",
      ...(argv[2] ? { providerId: parseSupportedProviderId(argv[2]) } : {}),
    };
  }
  return undefined;
}
