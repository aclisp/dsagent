import { stat } from "node:fs/promises";
import path from "node:path";
import { ProjectTrustStore, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getDSCodeAgentDir } from "./auth.ts";
import { askDSCodeProjectTrust } from "./project-trust.ts";
import type { ScheduleTarget, WorkspaceScheduler, WorkspaceSchedulerFactory } from "./session-port.ts";
import type { TuiScheduledTurns } from "./tui-scheduled-turns.ts";

/** CLI lifetime. Extension replacement only detaches the current destination. */
export class InteractiveScheduler {
  private current?: { ctx: ExtensionContext; turns: TuiScheduledTurns; target: ScheduleTarget };
  private owner?: { cwd: string; scheduler: WorkspaceScheduler };
  private readonly trust = new Map<string, boolean>();
  private pending = Promise.resolve();
  private suspended = false;
  private closing = false;
  private readonly open: WorkspaceSchedulerFactory;
  private readonly trustOverride: boolean | undefined;

  constructor(open: WorkspaceSchedulerFactory, trustOverride?: boolean) {
    this.open = open;
    this.trustOverride = trustOverride;
  }

  recordTrust(cwd: string, trusted: boolean): void { this.trust.set(cwd, trusted); }

  attach(ctx: ExtensionContext, turns: TuiScheduledTurns, resume = false): Promise<void> {
    if (resume) this.suspended = false;
    this.current = { ctx, turns, target: { kind: "tui", workspaceId: ctx.cwd, port: turns.port } };
    return this.refresh(false);
  }

  detach(): void {
    this.current?.turns.detach();
    delete this.current;
    if (!this.suspended) this.owner?.scheduler.setTarget(undefined);
  }

  get busy(): boolean { return this.current?.turns.busy ?? false; }
  sharedFor(cwd: string): WorkspaceScheduler | null {
    return this.owner?.cwd === cwd ? this.owner.scheduler : null;
  }

  suspend(): void {
    this.suspended = true;
    this.owner?.scheduler.setTarget(undefined);
  }

  resumeTui(): Promise<void> {
    this.suspended = false;
    return this.refresh(false);
  }

  private async authorize(ctx: ExtensionContext, mayCreate: boolean): Promise<boolean> {
    if (!ctx.isProjectTrusted() || this.trustOverride === false) return false;
    const directory = getDSCodeAgentDir();
    const store = new ProjectTrustStore(directory);
    const decision = this.trustOverride ?? store.get(ctx.cwd) ?? this.trust.get(ctx.cwd) ?? null;
    if (decision !== null) return decision;
    // Pi implicitly trusts folders with no Pi resources. A schedule is itself
    // active project content and requires the ordinary project trust decision.
    if (!mayCreate) {
      try { await stat(path.join(ctx.cwd, ".dscode", "schedules.yaml")); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    }
    const result = await askDSCodeProjectTrust(ctx.cwd, ctx, directory);
    const trusted = result.trusted === "yes";
    if (result.remember) store.set(ctx.cwd, trusted);
    this.recordTrust(ctx.cwd, trusted);
    return trusted;
  }

  /** The skill's first apply_patch also works in a workspace with no schedule file yet. */
  async prepareEdit(): Promise<boolean> {
    await this.refresh(true);
    return this.owner !== undefined && !this.suspended;
  }

  private refresh(mayCreate: boolean): Promise<void> {
    const current = this.current;
    const attempt = this.pending.then(async () => {
      const active = () => current !== undefined && this.current === current && !this.closing && !this.suspended;
      if (!current || !active()) return;
      const ctx = current.ctx;
      if (this.owner && (this.owner.cwd !== ctx.cwd || !ctx.isProjectTrusted())) {
        const owner = this.owner;
        delete this.owner;
        await owner.scheduler.close();
      }
      if (!active()) return;
      if (!this.owner) {
        const trusted = await this.authorize(ctx, mayCreate);
        if (!active() || !trusted) return;
        const scheduler = await this.open({
          workspacePath: ctx.cwd,
          onNotice: message => this.current?.ctx.ui.notify(message, "warning"),
          onOwnershipLost: error => {
            delete this.owner;
            this.current?.ctx.ui.notify(error.message, "error");
          },
        });
        if (!active()) { await scheduler.close(); return; }
        this.owner = { cwd: ctx.cwd, scheduler };
      }
      this.owner.scheduler.setTarget(current.target);
    });
    return this.pending = attempt.catch(error => {
      if (this.current === current) current?.ctx.ui.notify(
        `Scheduler: ${error instanceof Error ? error.message : String(error)}`, "warning",
      );
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    this.suspend();
    await this.pending;
    const owner = this.owner;
    delete this.owner;
    await owner?.scheduler.close();
  }
}
