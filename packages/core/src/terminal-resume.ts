import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs, type Args, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatProgramResume, formatProgramResumeClear, type ProgramResumeCommand } from "@earendil-works/pi-tui";
import type { PermissionMode } from "./config.ts";
import { isDSCodeChild } from "./dscode-command.ts";
import { isSupportedProviderId, providerEnvironmentKey } from "./providers.ts";
import type { DSCodeRuntimeOptions, ParsedRuntimeArgs } from "./runtime-options.ts";
import { DEFAULT_DEEPSEEK_BASE_URL, getStoredDeepSeekBaseUrl } from "./settings.ts";

// These overrides have no equivalent CLI flag. Dropping them could change policy or profile.
const MANUAL_ONLY_ENV = ["DSCODE_CONFIG_PATH", "DSCODE_SANDBOX_IMAGE", "DSCODE_WINDOWS_SANDBOX",
  "DSCODE_SHELL", "DSCODE_SQLITE_HOME", "DSCODE_CREDENTIALS_STORE", "DSCODE_ARCHIVED_SESSIONS_DIR", "PI_PACKAGE_DIR"];
function canReplay(pi: Args, options: DSCodeRuntimeOptions): boolean {
  if (pi.print || pi.mode === "rpc" || pi.mode === "json" || pi.noSession || pi.unknownFlags.size ||
      pi.systemPrompt !== undefined || pi.appendSystemPrompt || pi.apiKey !== undefined) return false;
  // Do not store inline secrets/remote resource URLs or reinterpret option-looking resource values.
  const values = [pi.tools, pi.excludeTools, pi.extensions, pi.skills, pi.models, pi.themes, pi.promptTemplates];
  if (values.some(list => list?.some(value => /^(?:-|~)|:\/\//.test(value)))) return false;
  return !MANUAL_ONLY_ENV.some(key => process.env[key]) &&
    options.baseUrl === (getStoredDeepSeekBaseUrl() ?? DEFAULT_DEEPSEEK_BASE_URL);
}

function resumeCommand(ctx: ExtensionContext, permission: PermissionMode, options: DSCodeRuntimeOptions,
  pi: Args, home: string, launchCwd: string): ProgramResumeCommand | undefined {
  const manager = ctx.sessionManager;
  const file = manager.getSessionFile();
  const cwd = manager.getCwd();
  const provider = ctx.model?.provider ?? options.providerId;
  const model = ctx.model?.id ?? options.modelId;
  // Do not resolve startup resource paths relative to a different session's workspace.
  if (!file || !path.isAbsolute(file) || !existsSync(file) || cwd !== launchCwd ||
      !isSupportedProviderId(provider) || model.startsWith("-") ||
      options.activeTools.some(tool => tool.startsWith("-"))) return;
  const keyName = providerEnvironmentKey(provider);
  if (keyName && process.env[keyName]) return; // A clean restart might select a different account.
  const directory = path.resolve(manager.getSessionDir());
  const id = manager.getSessionId();
  const byId = path.dirname(file) === directory && /^[a-z0-9][a-z0-9_-]*$/i.test(id) && file.endsWith(`_${id}.jsonl`);
  const argv = ["dscode", "--agent-dir", home, "--session-dir", directory,
    "--session", byId ? id : file, "--permission", permission, "--sandbox", options.sandbox,
    "--transport", options.transport, "--prompt-contract", options.promptContract, "--provider", provider, "--model", model];
  if (options.network) argv.push("--network");
  if (options.noMcp) argv.push("--no-mcp");
  if (options.noTools) argv.push("--no-tools");
  else if (options.toolsExplicit && options.activeTools.length) argv.push("--tools", options.activeTools.join(","));
  else if (options.toolsExplicit) argv.push("--tools="); // Empty initial selection, not a ban on tools.
  // Pi's own restriction/resource parser, before injecting DSCode's built-in theme paths.
  argv.push(...pi.resumeFlags);
  if (!ctx.isProjectTrusted() && pi.projectTrustOverride !== false) argv.push("--no-approve");
  if (pi.offline || process.env.PI_OFFLINE === "1") argv.push("--offline");
  return { argv, cwd };
}

export interface TerminalResume {
  refresh(ctx: ExtensionContext, permission: PermissionMode): void;
  clear(): void;
  stop(fromSignal: boolean): void;
}

// Pi 1.8 exposes the same SessionManager to the extension and the interactive shutdown wrapper.
// Scope that notification to its TUI; the prototype patch must not retain a process token.
const registrations = new WeakMap<object, TerminalResume>();
export function stopInteractiveResume(manager: object, fromSignal: boolean): void {
  registrations.get(manager)?.stop(fromSignal);
}

/** One signed registration per terminal process, shared across replacement extension runtimes. */
export function createTerminalResume(token: string | undefined, parsed: ParsedRuntimeArgs, home: string): TerminalResume | undefined {
  if (!token || !process.stdout.isTTY || !process.stdin.isTTY || isDSCodeChild()) return;
  const pi = parseArgs(parsed.piArgs);
  if (!canReplay(pi, parsed.options)) return;
  const launchCwd = process.cwd();
  const sender = () => ({ token, pid: process.pid, time: Math.floor(Date.now() / 1000) });
  let registered: ProgramResumeCommand | undefined;
  let stopped = false;
  function report(command?: ProgramResumeCommand, force = false): void {
    if (stopped || (!force && JSON.stringify(command) === JSON.stringify(registered))) return;
    const sequence = command && formatProgramResume(command, sender());
    if (registered) process.off("SIGCONT", onContinue);
    // Over-limit commands can't replace the old one; explicitly clear it instead.
    if (sequence || registered) process.stdout.write(sequence ?? formatProgramResumeClear(sender()));
    registered = sequence ? command : undefined;
    if (registered && process.platform !== "win32") process.on("SIGCONT", onContinue);
  }
  function onContinue() { report(registered, true); }
  const resume: TerminalResume = {
    refresh(ctx, permission) {
      if (ctx.mode !== "tui" || stopped) return;
      registrations.set(ctx.sessionManager, resume);
      report(resumeCommand(ctx, permission, parsed.options, pi, home, launchCwd));
    },
    clear: () => report(),
    stop(fromSignal) {
      if (stopped) return;
      if (!fromSignal) report();
      stopped = true;
      process.off("SIGCONT", onContinue);
    },
  };
  return resume;
}
