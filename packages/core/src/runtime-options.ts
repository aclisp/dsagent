import path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { parseArgs as parsePiArgs } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import {
  permissionSchema,
  transportSchema,
  type ModelTransport,
  type PermissionMode,
} from "./config.ts";
import { isMcpTool } from "./pi-builtins.ts";
import { DSCODE_VERSION } from "./version.ts";
import { isStandalone } from "./distribution.ts";
import {
  DEFAULT_DEEPSEEK_BASE_URL,
  getDSCodeStorageSettings,
  getStoredDeepSeekBaseUrl,
  normalizeDeepSeekBaseUrl,
} from "./settings.ts";
import {
  defaultModelForProvider,
  getStoredModelSelection,
  parseSupportedProviderId,
  SUPPORTED_PROVIDER_IDS,
  type SupportedProviderId,
} from "./providers.ts";

export const sandboxModeSchema = z.enum(["read-only", "workspace-write", "danger-full-access"]);
export type SandboxMode = z.infer<typeof sandboxModeSchema>;
export const promptContractSchema = z.enum(["engineering", "none"]);
export type PromptContractMode = z.infer<typeof promptContractSchema>;
const effortSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export interface DSCodeRuntimeOptions {
  cwd: string;
  providerId: SupportedProviderId;
  baseUrl: string;
  modelId: string;
  /** Explicit CLI/environment override; defaults are resolved by the session runtime. */
  effort?: ThinkingLevel;
  transport: ModelTransport;
  promptContract: PromptContractMode;
  permission: PermissionMode;
  sandbox: SandboxMode;
  network: boolean;
  activeTools: string[];
  toolsExplicit: boolean;
  noTools: boolean;
  noMcp: boolean;
  noSkills?: boolean;
  additionalSkillPaths?: string[];
  /** Current Pi project-trust context, supplied by an existing runtime on handoff. */
  projectTrusted?: boolean;
}

export type SessionAccess = Pick<DSCodeRuntimeOptions, "permission" | "sandbox" | "network">;

export interface ParsedRuntimeArgs {
  options: DSCodeRuntimeOptions;
  accessOverrides: Partial<SessionAccess>;
  piArgs: string[];
  modelPinned: boolean;
  help: boolean;
  version: boolean;
}

export function parseRuntimeArgs(argv: string[]): ParsedRuntimeArgs {
  const forwarded: string[] = [];
  const storedSelection = getStoredModelSelection();
  let cwd = process.cwd();
  let baseUrl =
    process.env.DEEPSEEK_BASE_URL ??
    getStoredDeepSeekBaseUrl() ??
    DEFAULT_DEEPSEEK_BASE_URL;
  let providerId = parseSupportedProviderId(
    process.env.DSCODE_PROVIDER ?? storedSelection?.providerId ?? "deepseek",
  );
  let providerExplicit = process.env.DSCODE_PROVIDER !== undefined;
  let modelExplicit = process.env.DSCODE_MODEL !== undefined;
  let modelId =
    process.env.DSCODE_MODEL ??
    (storedSelection?.providerId === providerId ? storedSelection.modelId : undefined);
  let effort = process.env.DSCODE_EFFORT;
  let transport = transportSchema.parse(process.env.DSCODE_TRANSPORT ?? "responses");
  let promptContract = promptContractSchema.parse(
    process.env.DSCODE_PROMPT_CONTRACT ?? "engineering",
  );
  const accessOverrides: Partial<SessionAccess> = {};
  if (process.env.DSCODE_PERMISSION !== undefined) accessOverrides.permission = permissionSchema.parse(process.env.DSCODE_PERMISSION);
  if (process.env.DSCODE_SANDBOX !== undefined) accessOverrides.sandbox = sandboxModeSchema.parse(process.env.DSCODE_SANDBOX);
  let activeTools: string[] | undefined;
  let toolsExplicit = false;
  let noTools = false;
  let noMcp = false;
  let noSkills = false;
  const additionalSkillPaths: string[] = [];
  let help = false;
  let version = false;
  let yolo = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    const [flag, inlineValue] = splitFlag(argument);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      const value = argv[index + 1];
      if (!value) throw new Error(`${flag} requires a value`);
      index += 1;
      return value;
    };

    if (flag === "-C" || flag === "--cwd") {
      cwd = path.resolve(takeValue());
    } else if (flag === "--provider") {
      providerId = parseSupportedProviderId(takeValue());
      providerExplicit = true;
      if (!modelExplicit) modelId = undefined;
    } else if (flag === "--base-url") {
      baseUrl = takeValue();
    } else if (flag === "--transport") {
      transport = transportSchema.parse(takeValue());
    } else if (flag === "--prompt-contract") {
      promptContract = promptContractSchema.parse(takeValue());
    } else if (flag === "--permission") {
      accessOverrides.permission = permissionSchema.parse(takeValue());
    } else if (flag === "--sandbox") {
      accessOverrides.sandbox = sandboxModeSchema.parse(takeValue());
    } else if (flag === "--network" || flag === "--no-network") {
      accessOverrides.network = flag === "--network";
    } else if (flag === "--yes" || flag === "-y") {
      accessOverrides.permission = "full";
      yolo = true;
    } else if (flag === "--effort" || flag === "--thinking") {
      effort = takeValue();
    } else if (flag === "--model") {
      modelId = takeValue();
      modelExplicit = true;
    } else if (flag === "--tools") {
      activeTools = takeValue()
        .split(",")
        .map((tool) => tool.trim())
        .filter(Boolean);
      toolsExplicit = true;
    } else if (flag === "--no-tools") {
      noTools = true;
      toolsExplicit = true;
    } else if (flag === "--no-mcp") {
      if (inlineValue !== undefined) throw new Error("--no-mcp does not accept a value");
      noMcp = true;
    } else if (flag === "--no-skills") {
      if (inlineValue !== undefined) throw new Error("--no-skills does not accept a value");
      noSkills = true;
      forwarded.push("--no-skills");
    } else if (flag === "--skill") {
      const file = takeValue();
      additionalSkillPaths.push(file);
      forwarded.push("--skill", file);
    } else if (flag === "--help" || flag === "-h") {
      help = true;
    } else if (
      flag === "--version" ||
      flag === "-V" ||
      (flag === "version" && argv.length === 1)
    ) {
      version = true;
    } else {
      forwarded.push(argument);
    }
  }

  if (
    yolo &&
    !["--approve", "-a", "--no-approve", "-na"].some((flag) => hasFlag(forwarded, flag))
  ) {
    forwarded.unshift("--approve");
  }
  const pi = parsePiArgs(forwarded);
  const opensSession = Boolean(pi.continue || pi.resume || pi.session || pi.fork || pi.sessionId);
  if (getDSCodeStorageSettings().historyPersistence === "none" && !pi.noSession && !opensSession) {
    forwarded.unshift("--no-session");
  }
  modelId ??= defaultModelForProvider(providerId);
  const explicitEffort = effort === undefined ? undefined : effortSchema.parse(effort);
  // Pi reuses CLI overrides on /resume. Leave profile defaults in settings;
  // only pin a selection when requested or needed to bind an inline API key.
  const modelPinned = providerExplicit || modelExplicit || pi.apiKey !== undefined;
  if (modelPinned) forwarded.unshift("--model", modelId, "--provider", providerId);
  if (explicitEffort !== undefined) forwarded.unshift("--thinking", explicitEffort);
  activeTools = noTools ? [] : [...new Set(activeTools ?? ["read", "exec_command", "write_stdin", "apply_patch", "codemode"])];
  if (noMcp) activeTools = activeTools.filter((tool) => !isMcpTool(tool));

  return {
    options: {
      cwd,
      providerId,
      baseUrl: normalizeDeepSeekBaseUrl(baseUrl),
      modelId,
      ...(explicitEffort !== undefined ? { effort: explicitEffort } : {}),
      transport,
      promptContract,
      permission: accessOverrides.permission ?? "auto",
      sandbox: accessOverrides.sandbox ?? (isStandalone ? "danger-full-access" : "workspace-write"),
      network: accessOverrides.network ?? false,
      activeTools,
      toolsExplicit,
      noTools,
      noMcp,
      ...(noSkills ? { noSkills: true } : {}),
      ...(additionalSkillPaths.length ? { additionalSkillPaths } : {}),
    },
    accessOverrides,
    piArgs: forwarded,
    modelPinned,
    help,
    version,
  };
}

export function printDSCodeHelp(): void {
  process.stdout.write(`DSCode ${DSCODE_VERSION} — local-first coding agent

Usage:
  dscode [options] [prompt]
  dscode -p "task"                 Non-interactive text mode
  dscode --mode json -p "task"     JSONL/CI mode
  dscode --mode rpc                IDE/RPC server
  dscode --resume                  Pick a saved session
  dscode --continue                Continue the latest workspace session
  dscode mcp <command>             Pi MCP configuration and authentication

DSCode options:
  -C, --cwd <dir>                  Workspace directory
  --agent-dir <dir>                DSCode home directory (overrides DSCODE_HOME)
  --provider <id>                  ${SUPPORTED_PROVIDER_IDS.join("|")}
  --base-url <url>                 DeepSeek API base URL
  --model <id>                     Model ID (provider default when omitted)
  --effort <level>                 Alias for --thinking; overrides saved effort settings
  --transport <responses|chat>     API transport (default: responses)
  --prompt-contract <mode>         engineering|none (default: engineering)
  --tools <names>                  Select initially active tools
                                   Default: read,exec_command,write_stdin,apply_patch,codemode
  --no-mcp                         Skip MCP connections and tools
  --no-tools                       Disable all tools and MCP, regardless of argument order
  --permission <mode>              ask|auto|full (full grants host + network)
  --sandbox <mode>                 read-only|workspace-write|danger-full-access
  --network, --no-network          Set the session's base command and web tool network access
  -y, --yes                        YOLO: trust project, skip approvals, allow host + network

Session and editor features:
  /help /settings /new /clear /name /resume /tree /compact /reload /export /mcp
  Ctrl+O tool folding, Ctrl+G external editor, Ctrl+P model cycle
  --name, --fork, --session, --session-dir, --skill, --no-skills${isStandalone ? "" : ", --extension"}
  --mode text|json|rpc, --print, --no-session, --continue, --resume

DSCode commands:
  dscode channels login wechat     Bind the server's personal WeChat channel (restart server after login)
  dscode channels --license        Show WeChat upstream attribution
  /permissions /effort /base-url /status /undo /checkpoints /diff /jobs /doctor
  /web [--host <address>] [--port <port>] [--url <origin>]
  /web status /tui                 Hand conversation to Web and take it back

Authentication:
  dscode login [provider]          Sign in to a supported model provider
  dscode logout [provider]         Remove the selected provider credential
  dscode auth status               Show credential sources without revealing secrets
  /login                           Choose a provider interactively
  /login <provider>                Authenticate a specific provider

${isStandalone
  ? `Standalone: file credentials; local skills and MCP; no user extensions or package management.
  --update-bundled-tools           Update managed fd/rg from this executable and exit
Default sandbox: danger-full-access (approvals still apply).`
  : `Experimental Windows sandbox:
  dscode sandbox setup             Install identities and WFP filters (elevated terminal)
  dscode sandbox status            Inspect native sandbox readiness
  dscode sandbox uninstall         Remove native sandbox state (elevated terminal)
  DSCODE_WINDOWS_SANDBOX=1         Explicitly opt in after setup succeeds`}
`);
}

function splitFlag(argument: string): [string, string | undefined] {
  if (!argument.startsWith("--") || !argument.includes("=")) return [argument, undefined];
  const index = argument.indexOf("=");
  return [argument.slice(0, index), argument.slice(index + 1)];
}

function hasFlag(args: string[], flag: string): boolean {
  return args.some((argument) => argument === flag || argument.startsWith(`${flag}=`));
}
