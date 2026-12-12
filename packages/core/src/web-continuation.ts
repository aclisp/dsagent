import { randomBytes } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getWebWorkspaceSettings, saveWebWorkspaceSettings } from "./settings.ts";
import { loadSessionPosition, type DSCodeSessionRuntime, type SessionHandoff, type SessionPosition } from "./session-handoff.ts";
import type { DSCodeRuntimeOptions } from "./runtime-options.ts";
import type { InteractiveScheduler } from "./interactive-scheduler.ts";
import type { WorkspaceScheduler } from "./session-port.ts";
import type { TuiScheduledTurns } from "./tui-scheduled-turns.ts";

export interface WebPreferences {
  host: string;
  port: number;
  url?: string;
}

export interface WebContinuationService {
  readonly url: string | undefined;
  readonly qr: string | undefined;
  /** Revoke the old credential before persisting and enabling its replacement. */
  rotateLink(id: string, save: () => Promise<void>): Promise<void>;
  activate?(): void;
  status?(): string;
  /** Synchronously close request admission and check all runtime/job state. */
  prepareTakeback(): SessionHandoff;
  suspendForTakeback?(): SessionHandoff;
  resumeAfterTakeback?(): void;
  close(): Promise<void>;
}

export interface StartWebContinuationOptions {
  linkId: string;
  network: WebPreferences;
  runtimeOptions: DSCodeRuntimeOptions;
  position: SessionPosition | null;
  sessionName?: string;
  sessionDir: string;
  sharedScheduler?: WorkspaceScheduler | null;
  onStopped(error?: unknown): void;
  onNotice?(message: string): void;
}

export type WebContinuationFactory = (options: StartWebContinuationOptions) => Promise<WebContinuationService>;

export function parseWebArguments(args: string): Partial<WebPreferences> | "status" | "rotate-id" {
  const tokens = args.trim() ? args.trim().split(/\s+/) : [];
  if (tokens.length === 1 && (tokens[0] === "status" || tokens[0] === "rotate-id")) return tokens[0];
  const result: Partial<WebPreferences> = {};
  for (let i = 0; i < tokens.length; i++) {
    const match = /^--(host|port|url)(?:=(.*))?$/.exec(tokens[i]!);
    if (!match) throw new Error("Usage: /web [--host <address>] [--port <port>] [--url <origin>], /web status, or /web rotate-id");
    const name = match[1] as keyof WebPreferences;
    const value = match[2] ?? tokens[++i];
    if (!value || value.startsWith("--")) throw new Error(`--${name} requires a value`);
    if (name === "port") result.port = Number(value);
    else result[name] = value;
  }
  return result;
}

const WEB_DEFAULTS: WebPreferences = { host: "127.0.0.1", port: 8899 };
const WEB_OPTION_DESCRIPTIONS = {
  host: "Listen address (e.g. 127.0.0.1 or 0.0.0.0)",
  port: "Listen port (1–65535, e.g. 8899)",
  url: "Browser origin (derived from host and port if unset)",
} satisfies Record<keyof WebPreferences, string>;

function completeWebArguments(prefix: string, cwd: string) {
  // Pi replaces the entire argument prefix, so carry completed options into each result.
  const token = /\S*$/.exec(prefix)![0];
  const before = prefix.slice(0, prefix.length - token.length);
  const pending = /(?:^|\s)--(host|port|url)\s+$/.exec(before);
  const inline = /^--(host|port|url)=(.*)$/.exec(token);
  const key = (pending?.[1] ?? inline?.[1]) as keyof WebPreferences | undefined;
  try {
    const completed = parseWebArguments(pending ? before.slice(0, pending.index) : before);
    if (typeof completed === "string" || token === "status" || token === "rotate-id") return null;
    const { global, workspace } = getWebWorkspaceSettings(cwd);
    const saved = { ...global, ...workspace };
    const host = completed.host ?? saved.host ?? WEB_DEFAULTS.host;
    const port = completed.port ?? saved.port ?? WEB_DEFAULTS.port;
    const needsUrl = ["0.0.0.0", "::", "[::]"].includes(host) && completed.url === undefined && saved.url === undefined;
    const lanExample = `http://192.168.1.20:${port}`;
    if (key) {
      const partial = pending ? token : inline![2]!;
      const seen = new Set<string>();
      const sources = [
        { value: workspace[key], description: "Saved for this workspace" },
        { value: global[key], description: "Global default" },
        { value: WEB_DEFAULTS[key], description: "Built-in default" },
      ];
      return sources.flatMap(({ value, description }) => {
        const label = webCandidateValue(key, value);
        if (label === undefined || seen.has(label) || !label.startsWith(partial) || label === partial) return [];
        seen.add(label);
        return [{ value: `${before}${pending ? "" : `--${key}=`}${label}`, label, description }];
      });
    }

    const keys: (keyof WebPreferences)[] = needsUrl ? ["url", "host", "port"] : ["host", "port", "url"];
    const items = keys.filter(option => completed[option] === undefined && `--${option}`.startsWith(token)).map(option => ({
      value: `${before}--${option} `,
      label: `--${option}`,
      description: option === "url" && needsUrl ? `Required for wildcard host (e.g. ${lanExample})` : WEB_OPTION_DESCRIPTIONS[option],
    }));
    if (!before.trim() && "status".startsWith(token)) {
      items.push({ value: `${before}status`, label: "status", description: "Show the running service and its URL" });
    }
    if (!before.trim() && "rotate-id".startsWith(token)) {
      items.push({ value: `${before}rotate-id`, label: "rotate-id", description: "Replace the private Web link ID" });
    }
    return items;
  } catch {
    // Completion should not interrupt typing when the command or config is incomplete or invalid.
    return null;
  }
}

export function resolveWebPreferences(saved: Partial<WebPreferences>, overrides: Partial<WebPreferences>): WebPreferences {
  const preferences = { ...WEB_DEFAULTS, ...saved, ...overrides };
  preferences.host = normalizeWebHost(preferences.host);
  preferences.port = validateWebPort(preferences.port);
  if (preferences.url !== undefined) preferences.url = normalizeWebUrl(preferences.url);
  webOrigin(preferences);
  return preferences;
}

function webCandidateValue(key: keyof WebPreferences, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    if (key === "host") return normalizeWebHost(value);
    if (key === "port") return String(validateWebPort(value));
    return normalizeWebUrl(value);
  } catch {
    return undefined;
  }
}

function normalizeWebHost(host: unknown): string {
  if (typeof host !== "string" || !host || /[\s/\\?#@]/.test(host)) {
    throw new Error("Web host must be a hostname or IP address, without a URL scheme or path.");
  }
  return host.replace(/^\[([\da-fA-F:]+)\]$/, "$1");
}

function validateWebPort(port: unknown): number {
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Web port must be an integer between 1 and 65535.");
  }
  return port;
}

function normalizeWebUrl(url: unknown): string {
  const parsed = typeof url === "string" ? new URL(url) : undefined;
  if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password ||
    parsed.search || parsed.hash || parsed.pathname !== "/") {
    throw new Error("Web URL must be an HTTP(S) origin, without a path, credentials, query, or fragment.");
  }
  return parsed.origin;
}

export function webOrigin(preferences: WebPreferences): string {
  if (preferences.url !== undefined) return preferences.url;
  const host = preferences.host.includes(":") ? `[${preferences.host}]` : preferences.host;
  const parsed = new URL(`http://${host}:${preferences.port}`);
  if (["0.0.0.0", "[::]"].includes(parsed.hostname)) {
    throw new Error("A wildcard Web host requires --url <origin> (for example --url http://192.168.1.20:8899).");
  }
  return parsed.origin;
}

const REMINDER = "Web continuation is active. Run /tui before continuing here.";

function generateWebWorkspaceId(): string {
  return randomBytes(24).toString("base64url");
}

/** Owned by the CLI, independent of any one Pi session/extension instance. */
export class WebContinuationController {
  private service: WebContinuationService | undefined;
  private network: WebPreferences | undefined;
  private workspace: string | undefined;
  private current: { runtime: DSCodeSessionRuntime; ctx: ExtensionContext } | undefined;
  private transitioning = false;
  private readonly startService: WebContinuationFactory;
  private readonly schedules: InteractiveScheduler | undefined;

  constructor(startService: WebContinuationFactory, schedules?: InteractiveScheduler) {
    this.startService = startService;
    this.schedules = schedules;
  }

  attach(runtime: DSCodeSessionRuntime, ctx: ExtensionContext, turns?: TuiScheduledTurns): Promise<void> | void {
    this.current = { runtime, ctx };
    this.remind();
    if (turns) return this.schedules?.attach(ctx, turns, !this.service && !this.transitioning);
  }

  detach(): void {
    this.current = undefined;
  }

  private remind(): void {
    this.current?.ctx.ui.setWidget("dscode-web", this.service ? [REMINDER] : undefined);
  }

  private notify(message: string, type: "info" | "warning" | "error" = "info"): void {
    this.current?.ctx.ui.notify(message, type);
  }

  private async rotateLink(cwd: string, service: WebContinuationService | undefined): Promise<void> {
    const id = generateWebWorkspaceId();
    const save = () => saveWebWorkspaceSettings({ cwd, id, overrides: {} });
    if (!service) {
      await save();
      this.notify("Web link ID rotated. Run /web to get the new link.");
      return;
    }
    try {
      await service.rotateLink(id, save);
    } catch (error) {
      throw new Error(`Web access remains disabled. Retry /web rotate-id: ${errorMessage(error)}`);
    }
    if (this.service === service && service.url) {
      this.notify(`Web link ID rotated.\n${service.url}\n${service.qr}`);
    }
  }

  register(pi: ExtensionAPI, baseOptions: DSCodeRuntimeOptions): void {
    pi.registerCommand("web", {
      description: "Continue in a browser; Enter uses defaults, Space shows options",
      getArgumentCompletions: prefix => completeWebArguments(prefix, this.current?.ctx.cwd ?? baseOptions.cwd),
      handler: async (args, ctx) => {
        if (ctx.mode !== "tui") return;
        try {
          const overrides = parseWebArguments(args);
          if (overrides === "status") {
            this.notify(this.service
              ? `Web is running.\n${this.service.url ?? "Browser access is disabled."}\n${this.service.status?.() ?? ""}`
              : "Web is stopped.");
            return;
          }
          if (this.transitioning) throw new Error("A Web handoff is already in progress.");
          if (overrides === "rotate-id") {
            this.transitioning = true;
            try { await this.rotateLink(this.workspace ?? this.current!.runtime.getOptions().cwd, this.service); }
            finally { this.transitioning = false; }
            return;
          }
          if (this.service) {
            const requested = resolveWebPreferences(this.network!, overrides);
            if (JSON.stringify(requested) !== JSON.stringify(this.network)) {
              throw new Error("Run /tui before changing the Web service's network parameters.");
            }
            this.notify(`Web is running.\n${this.service.url ?? "Browser access is disabled. Retry /web rotate-id."}\n${this.service.status?.() ?? ""}\n${this.service.qr ?? ""}`);
            return;
          }
          this.transitioning = true;
          let routingSuspended = false;
          try {
            const runtime = this.current!.runtime;
            runtime.assertIdle();
            const position = runtime.getPosition();
            const sessionName = ctx.sessionManager.getSessionName();
            const runtimeOptions = runtime.getOptions();
            const { global, workspace, id, needsMigration } = getWebWorkspaceSettings(runtimeOptions.cwd);
            const network = resolveWebPreferences({ ...global, ...workspace }, overrides);
            const linkId = id ?? generateWebWorkspaceId();
            if (this.schedules) {
              await this.schedules.prepareEdit();
              runtime.assertIdle();
              this.schedules.suspend();
              routingSuspended = true;
            }
            let service: WebContinuationService | undefined;
            service = await this.startService({
              linkId, network, position, runtimeOptions, sessionDir: runtime.sessionDir,
              ...(this.schedules ? { sharedScheduler: this.schedules.sharedFor(runtimeOptions.cwd) } : {}),
              ...(sessionName ? { sessionName } : {}),
              onStopped: (error) => {
                if (this.service !== service) return;
                this.schedules?.suspend();
                this.service = undefined;
                this.network = undefined;
                this.workspace = undefined;
                this.remind();
                this.notify(`Web stopped${error ? `: ${errorMessage(error)}` : "."} Use /resume to recover saved work.`, "error");
              },
              onNotice: message => { if (service && this.service === service) this.notify(message, "warning"); },
            });
            try {
              runtime.assertIdle();
              if (this.current?.runtime !== runtime || !samePosition(position, runtime.getPosition())) {
                throw new Error("The TUI conversation changed while starting Web. Retry /web.");
              }
              service.activate?.();
            } catch (error) {
              await service.close();
              throw error;
            }
            this.service = service;
            routingSuspended = false;
            this.network = network;
            this.workspace = runtimeOptions.cwd;
            this.remind();
            this.notify(`Web is running.\n${service.url}\n${service.status?.() ?? ""}\n${service.qr}\nRun /tui when you return.`);
            if (!id || needsMigration || Object.keys(overrides).length > 0) {
              try {
                await saveWebWorkspaceSettings({ cwd: runtimeOptions.cwd, id: linkId, overrides });
              } catch (error) {
                this.notify(`Web is running, but its workspace settings were not saved; the browser URL may change on the next start: ${errorMessage(error)}`, "warning");
              }
            }
          } finally {
            this.transitioning = false;
            if (routingSuspended) await this.schedules?.resumeTui();
          }
        } catch (error) {
          this.notify(errorMessage(error), "error");
        }
      },
    });

    pi.registerCommand("tui", {
      description: "Stop Web and resume its conversation here, keeping this TUI's settings",
      handler: async (args, ctx) => {
        if (ctx.mode !== "tui") return;
        let replacing = false;
        let resumeWeb: (() => void) | undefined;
        try {
          if (args.trim()) throw new Error("Usage: /tui");
          if (this.transitioning) throw new Error("A Web handoff is already in progress.");
          if (!this.service) { this.notify("Web is not running."); return; }
          this.current!.runtime.assertIdle();
          const options = this.current!.runtime.getOptions();
          if (options.cwd !== this.workspace) {
            throw new Error(`Return the TUI to ${this.workspace} before running /tui. Use /resume to select a session in that workspace.`);
          }
          // No await between the Web idle check and closing admission.
          const service = this.service;
          const reversible = service.suspendForTakeback !== undefined && service.resumeAfterTakeback !== undefined;
          const { position, sessionName } = reversible ? service.suspendForTakeback!() : service.prepareTakeback();
          if (reversible) resumeWeb = () => { if (this.service === service) service.resumeAfterTakeback!(); };
          this.transitioning = true;
          try {
            if (!reversible) await this.close();
            Object.assign(baseOptions, options);
            replacing = true;
            const controller = this;
            const result = await ctx.newSession({
              ...(position || sessionName ? {
                setup: async (manager) => {
                  if (position) loadSessionPosition(manager, position);
                  else if (sessionName) manager.appendSessionInfo(sessionName);
                },
              } : {}),
              withSession: async () => {
                await controller.current!.runtime.restoreOptions(options);
                controller.remind();
              },
            });
            if (result.cancelled) {
              const reopen = resumeWeb;
              resumeWeb = undefined;
              reopen?.();
              controller.notify(reversible ? "TUI resumption was cancelled; Web is still running."
                : "Web stopped. TUI resumption was cancelled; use /resume to recover saved work.", "warning");
              return;
            }
            resumeWeb = undefined;
            await this.schedules?.resumeTui();
            if (reversible) await this.close();
            controller.notify("Web stopped. Conversation resumed in the TUI.");
          } finally {
            this.transitioning = false;
          }
        } catch (error) {
          try { resumeWeb?.(); }
          catch (reopenError) { this.notify(`Could not reopen Web: ${errorMessage(reopenError)}`, "error"); }
          // A failed replacement can invalidate the old command context.
          const message = `${errorMessage(error)}${replacing ? " Use /resume to recover saved work." : ""}`;
          this.notify(message, "error");
        }
      },
    });
  }

  async close(): Promise<void> {
    const service = this.service;
    this.service = undefined;
    this.network = undefined;
    this.workspace = undefined;
    this.remind();
    await service?.close();
  }
}

function samePosition(a: SessionPosition | null, b: SessionPosition | null): boolean {
  return a === b || (a !== null && b !== null && a.sessionId === b.sessionId && a.leafId === b.leafId && a.sessionFile === b.sessionFile);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
