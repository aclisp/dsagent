import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { permissionSchema } from "./config.ts";
import { sandboxModeSchema, type SessionAccess } from "./runtime-options.ts";

const entryType = "dscode-permission";
const record = z.object({
  permission: permissionSchema,
  sandbox: sandboxModeSchema,
  network: z.boolean(),
  mac: z.string().regex(/^[a-f0-9]{64}$/),
});

function profileKey(home: string): Buffer {
  const file = path.join(home, "session-permissions.key");
  if (!existsSync(file)) {
    try {
      writeFileSync(file, randomBytes(32), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const key = readFileSync(file);
  if (key.length !== 32) throw new Error("Invalid session permissions key");
  return key;
}

/** Only the interactive CLI may persist or inherit access, never SDK or unattended runs. */
export class SessionPermissions {
  private key?: Buffer;
  private readonly home: string;
  private readonly overrides: Partial<SessionAccess>;

  constructor(home: string, overrides: Partial<SessionAccess>) {
    this.home = home;
    this.overrides = overrides;
  }

  private sign(ctx: ExtensionContext, parent: string | null, state: SessionAccess): Buffer {
    const manager = ctx.sessionManager;
    this.key ??= profileKey(this.home);
    return createHmac("sha256", this.key).update(JSON.stringify([
      entryType, manager.getSessionId(), manager.getSessionFile(), ctx.cwd, parent,
      state.permission, state.sandbox, state.network,
    ])).digest();
  }

  private read(ctx: ExtensionContext): SessionAccess | undefined {
    const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === entryType);
    // Never search past an unsigned, malformed or unverified newer decision.
    if (entry?.type !== "custom") return;
    const parsed = record.safeParse(entry.data);
    if (!parsed.success) return;
    const { mac, ...saved } = parsed.data;
    if (timingSafeEqual(Buffer.from(mac, "hex"), this.sign(ctx, entry.parentId, saved))) return saved;
  }

  restore(pi: ExtensionAPI, ctx: ExtensionContext, defaults: SessionAccess, reload: boolean): SessionAccess {
    const { permission, sandbox, network } = defaults;
    const initial = { permission, sandbox, network };
    if (ctx.mode !== "tui" || !ctx.sessionManager.getSessionFile()) return initial;
    let saved: SessionAccess | undefined;
    try {
      saved = this.read(ctx);
    } catch {
      ctx.ui.notify("Could not verify session permissions; using startup settings.", "warning");
      return initial;
    }
    // Reload is not a new invocation: keep changes made with /permissions.
    if (saved && reload) return saved;
    const next = saved ? { ...saved, ...this.overrides } : initial;
    if (saved) {
      // An inherited full mode would silently bypass a newly requested sandbox.
      const restricted = this.overrides.sandbox && this.overrides.sandbox !== "danger-full-access";
      if (saved.permission === "full" && (restricted || this.overrides.network === false)) {
        next.permission = initial.permission;
      }
      if (this.overrides.network === false && saved.sandbox === "danger-full-access") next.sandbox = initial.sandbox;
    }
    if (next.permission !== saved?.permission || next.sandbox !== saved.sandbox || next.network !== saved.network) {
      this.save(pi, ctx, next);
    }
    return next;
  }

  save(pi: ExtensionAPI, ctx: ExtensionContext, state: SessionAccess): void {
    if (ctx.mode !== "tui" || !ctx.sessionManager.getSessionFile()) return;
    try {
      const mac = this.sign(ctx, ctx.sessionManager.getLeafId(), state).toString("hex");
      pi.appendEntry(entryType, { ...state, mac });
    } catch {
      ctx.ui.notify("Could not save session permissions for resume.", "warning");
    }
  }
}
