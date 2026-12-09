import type { ScheduleTarget, SessionPort, SessionPortTurnListener, SessionPortTurnStartedListener, WorkspaceSchedulerFactory } from "@aclisp/dsagent-core/session-runtime";
import { acquireBackgroundResources } from "./background-resources.ts";
import { createTaskScheduler, resolveConfiguredTimezone, type TaskScheduler } from "./task-scheduler.ts";

/** The Web and TUI adapters are replaceable; the timers and workspace lease are not. */
export const openWorkspaceScheduler: WorkspaceSchedulerFactory = async options => {
  let target: ScheduleTarget | undefined;
  let bound: ScheduleTarget | undefined;
  let unbind: (() => void) | undefined;
  let ownershipLost: Error | undefined;
  let scheduler: TaskScheduler | undefined;
  let closing: Promise<void> | undefined;
  let lastNotice: string | undefined;
  const finished = new Set<SessionPortTurnListener>();
  const started = new Set<SessionPortTurnStartedListener>();
  const notify = (message: string) => {
    try { options.onNotice(message); } catch { /* Diagnostic observer. */ }
  };
  const port: SessionPort = {
    async activate() {
      if (!target) throw new Error("Workspace has no active schedule destination");
      return target.port.activate(target.workspaceId);
    },
    async submitTurn(_workspaceId, message, context) {
      const current = target;
      if (!current) return { status: "busy" };
      try { return await current.port.submitTurn(current.workspaceId, message, context); }
      catch (error) {
        // The Web gate can close while submitTurn awaits workspace activation.
        if (target !== current) return { status: "busy" };
        throw error;
      }
    },
    subscribe(listener) { finished.add(listener); return () => finished.delete(listener); },
    subscribeTurnStarted(listener) { started.add(listener); return () => started.delete(listener); },
  };
  const release = await acquireBackgroundResources({
    workspace: options.workspacePath,
    accounts: [],
    onCompromised(error) {
      ownershipLost = error;
      target = undefined;
      if (scheduler) {
        void close().catch(() => notify("Could not clean up the workspace scheduler"));
        options.onOwnershipLost(error);
      }
    },
  });
  const close = (): Promise<void> => closing ??= (async () => {
    target = undefined;
    unbind?.();
    try { await scheduler?.dispose(); }
    finally { await release(); }
  })();
  try {
    const notice = (message?: string) => {
      if (message && message !== lastNotice) notify(`Scheduler: ${message}`);
      lastNotice = message;
    };
    scheduler = await createTaskScheduler({
      workspaceId: options.workspacePath,
      workspacePath: options.workspacePath,
      timezone: resolveConfiguredTimezone(process.env.TZ),
      sessionPort: port,
      startPaused: true,
      supportsDelivery: delivery => delivery === "session" || bound?.kind === "web",
      get sourceDelivery() { return bound?.sourceDelivery; },
      logger: { error: (_context, message) => notice(message) },
      onStatusChange() {
        const status = scheduler?.getStatus();
        if (!status || closing) return;
        notice(/^(invalid|unavailable)/u.test(status) ? status : undefined);
      },
    });
    if (ownershipLost) throw ownershipLost;
    const status = scheduler.getStatus();
    if (/^(invalid|unavailable)/u.test(status)) notice(status);
    return {
      setTarget(next) {
        if (closing || ownershipLost) return;
        if (next && bound !== next) {
          const previous = bound;
          const unsubscribe = next.port.subscribe(async event => {
            for (const listener of finished) await listener(event);
          });
          let unsubscribeStarted: (() => void) | undefined;
          try {
            unsubscribeStarted = next.port.subscribeTurnStarted?.(async event => {
              for (const listener of started) await listener(event);
            });
          } catch (error) { unsubscribe(); throw error; }
          unbind?.();
          unbind = () => { unsubscribe(); unsubscribeStarted?.(); };
          bound = next;
          target = next;
          if (!previous) { scheduler!.start(); scheduler!.targetChanged(); }
          else if (previous.kind !== next.kind) scheduler!.targetChanged();
          return;
        }
        // A transition may return busy to new submissions, but retain the old
        // subscriptions until a new endpoint commits (or we close).
        target = next;
      },
      status: () => scheduler!.getStatus(),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
};
