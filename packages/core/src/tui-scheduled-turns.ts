import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { AgentSession, type ExtensionContext, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { SessionPort, SessionPortTurnEvent, SessionPortTurnListener, SessionPortTurnSubmission } from "./session-port.ts";

export interface TuiScheduledTurns {
  port: SessionPort;
  get busy(): boolean;
  detach(): void;
}

interface Admission {
  resolve(result: SessionPortTurnSubmission): void;
  reject(error: unknown): void;
}

const scheduled = new AsyncLocalStorage<{ session: AgentSession; warnings: Set<string> }>();

function scheduledUi(session: AgentSession, ui: ExtensionUIContext) {
  let dialogs = 0;
  const interactive = async <T>(show: () => Promise<T>): Promise<T> => {
    dialogs++;
    try { return await show(); }
    finally { dialogs--; }
  };
  const deny = (title: string): boolean => {
    const turn = scheduled.getStore();
    if (turn?.session !== session) return false;
    turn.warnings.add(title);
    return true;
  };
  const wrapped: ExtensionUIContext = {
    ...ui,
    confirm: async (...args) => !deny(args[0]) && interactive(() => ui.confirm(...args)),
    select: async (...args) => deny(args[0]) ? undefined : interactive(() => ui.select(...args)),
    input: async (...args) => deny(args[0]) ? undefined : interactive(() => ui.input(...args)),
    editor: async (...args) => deny(args[0]) ? undefined : interactive(() => ui.editor(...args)),
    custom: async (factory, options) => {
      if (deny("Interactive extension dialog")) throw new Error("Scheduled turns cannot open interactive dialogs.");
      return interactive(() => ui.custom(factory, options));
    },
  };
  return { ui: wrapped, hasDialog: () => dialogs > 0 };
}

function createTuiTurns(session: AgentSession, ui: ExtensionUIContext, hasDialog: () => boolean): TuiScheduledTurns {
  const listeners = new Set<SessionPortTurnListener>();
  let busy = false;
  let attached = true;
  let running = false;
  const unsubscribe = session.subscribe(event => {
    if (event.type === "agent_start") running = true;
    if (event.type === "agent_settled") running = false;
  });
  const ready = () => attached && !running && !hasDialog() && session.isIdle && !session.pendingMessageCount;
  async function run(turnId: string, message: string, admission: Admission): Promise<void> {
    const warnings = new Set<string>();
    let result: SessionPortTurnEvent | undefined;
    let started = false;
    try {
      if (!ready()) { admission.resolve({ status: "busy" }); return; }
      let output: string | null = null;
      let failed = false;
      let aborted = false;
      const unsubscribe = session.subscribe(event => {
        if (event.type === "agent_settled") aborted = event.aborted;
        if (event.type !== "message_end" || event.message.role !== "assistant") return;
        failed = event.message.stopReason === "error";
        aborted = event.message.stopReason === "aborted";
        output = event.message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n") || null;
      });
      try {
        await scheduled.run({ session, warnings }, () => session.prompt(message, {
          source: "extension",
          expandPromptTemplates: false,
          preflightResult(disposition) {
            if (disposition !== "started") return;
            started = true;
            admission.resolve({ status: "accepted", turnId });
          },
        }));
        if (!started) { admission.reject(new Error("The scheduled prompt did not start a turn.")); return; }
        const warning = warnings.size ? `Scheduled task skipped operations that require interaction. Retry them in the TUI: ${[...warnings].join("; ")}` : undefined;
        if (warning && attached) ui.notify(warning, "warning");
        result = aborted ? { status: "aborted", turnId }
          : failed ? { status: "failed", turnId }
            : { status: "completed", turnId, output, ...(warning ? { warnings: [warning] } : {}) };
      } catch (error) {
        if (!started) {
          // A normal TUI prompt can win during model/input preflight. It is
          // not an accepted scheduled turn, so use the scheduler's busy retry.
          if (!attached || !session.isIdle || running) admission.resolve({ status: "busy" });
          else admission.reject(error);
          return;
        }
        result = { status: "failed", turnId };
        if (attached) ui.notify(`Scheduled turn failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
      } finally { unsubscribe(); }
      // Let the scheduler record the accepted turn ID before reporting even a
      // synchronous model failure through the terminal event interface.
      await new Promise<void>(resolve => setImmediate(resolve));
      for (const listener of listeners) await listener(result);
    } finally { busy = false; }
  }
  return {
    get busy() { return busy || hasDialog(); },
    detach() { attached = false; unsubscribe(); },
    port: {
      activate: async () => ({ sessionId: session.sessionManager.getSessionId() }),
      async submitTurn(_workspaceId, message) {
        if (busy || !ready()) return { status: "busy" };
        const turnId = randomUUID();
        busy = true;
        return new Promise<SessionPortTurnSubmission>((resolve, reject) => {
          void run(turnId, message, { resolve, reject }).catch(reject);
        });
      },
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    },
  };
}

/** Use the live Pi session and wrap its UI before session_start is emitted. */
export function installTuiScheduledTurns(): {
  get(ctx: ExtensionContext): TuiScheduledTurns | undefined;
  restore(): void;
} {
  const adapters = new WeakMap<ExtensionContext["sessionManager"], TuiScheduledTurns>();
  const original = AgentSession.prototype.bindExtensions;
  const bind: typeof original = async function (this: AgentSession, bindings) {
    if (bindings.mode !== "tui" || !bindings.uiContext) return original.call(this, bindings);
    adapters.get(this.sessionManager)?.detach();
    const { ui, hasDialog } = scheduledUi(this, bindings.uiContext);
    adapters.set(this.sessionManager, createTuiTurns(this, bindings.uiContext, hasDialog));
    await original.call(this, { ...bindings, uiContext: ui });
  };
  AgentSession.prototype.bindExtensions = bind;
  return {
    get: ctx => adapters.get(ctx.sessionManager),
    restore() { if (AgentSession.prototype.bindExtensions === bind) AgentSession.prototype.bindExtensions = original; },
  };
}
