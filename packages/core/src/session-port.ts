export interface SessionPortActivation {
  sessionId: string;
}

/**
 * Internal provenance carried by non-browser Turns. This type is intentionally
 * kept on the in-process Session Port and is never part of the HTTP/SSE API.
 */
export interface SessionPortTurnSourceContext {
  readonly type: "im";
  readonly conversationAlias: string;
}

export interface SessionPortTurnContext {
  readonly source?: SessionPortTurnSourceContext;
}

export interface SessionPortTurnStartedEvent {
  readonly turnId: string;
  readonly context?: SessionPortTurnContext;
}

export type SessionPortTurnSubmission =
  | { status: "accepted"; turnId: string }
  | { status: "busy" };

export type SessionPortTurnEvent =
  | {
      status: "completed";
      turnId: string;
      output: string | null;
      /** The Agent finished, but some requested operations were not performed. */
      warnings?: readonly string[];
      context?: SessionPortTurnContext;
    }
  | { status: "failed"; turnId: string; context?: SessionPortTurnContext }
  | { status: "aborted"; turnId: string; context?: SessionPortTurnContext };

export type SessionPortTurnListener = (
  event: SessionPortTurnEvent,
) => void | Promise<void>;

export type SessionPortTurnStartedListener = (
  event: SessionPortTurnStartedEvent,
) => void | Promise<void>;

export interface SessionPort {
  activate(workspaceId: string): Promise<SessionPortActivation>;
  submitTurn(
    workspaceId: string,
    message: string,
    context?: SessionPortTurnContext,
  ): Promise<SessionPortTurnSubmission>;
  subscribe(listener: SessionPortTurnListener): () => void;
  /** Internal lifecycle hook; omitted by lightweight test or embedded ports. */
  subscribeTurnStarted?(
    listener: SessionPortTurnStartedListener,
  ): () => void;
}

export type SourceDeliveryRegistration = "registered" | "unavailable" | "failed";

export interface ScheduledSourceDeliveryPort {
  registerTurnForSourceDelivery(
    turnId: string,
    conversationAlias: string,
    listener?: (event: { turnId: string; status: "delivered" | "failed" | "abandoned" }) => void | Promise<void>,
  ): SourceDeliveryRegistration;
}

export interface ScheduleTarget {
  kind: "tui" | "web";
  workspaceId: string;
  port: SessionPort;
  sourceDelivery?: ScheduledSourceDeliveryPort;
}

/** One scheduler and lease owned by the interactive CLI, not a session or server. */
export interface WorkspaceScheduler {
  setTarget(target: ScheduleTarget | undefined): void;
  status(): string;
  close(): Promise<void>;
}

export type WorkspaceSchedulerFactory = (options: {
  workspacePath: string;
  onNotice(message: string): void;
  onOwnershipLost(error: Error): void;
}) => Promise<WorkspaceScheduler>;
