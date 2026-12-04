import path from "node:path";
import {
  hasTrustRequiringProjectResources,
  InteractiveMode,
} from "@earendil-works/pi-coding-agent";
import { Spacer, Text } from "@earendil-works/pi-tui";
import { stopInteractiveResume } from "./terminal-resume.ts";

const PATCH_MARKER = Symbol.for("dscode.runtime-branding");

interface RuntimeInteractiveMode {
  ui: {
    terminal: {
      setTitle(title: string): void;
    };
  };
  sessionManager: {
    getCwd(): string;
    getSessionName(): string | undefined;
  };
  settingsManager: {
    isProjectTrusted(): boolean;
  };
  chatContainer: {
    children: unknown[];
    addChild(child: unknown): void;
  };
}

interface RuntimeInteractivePrototype {
  [PATCH_MARKER]?: boolean;
  shutdown(this: RuntimeInteractiveMode, options?: { fromSignal?: boolean }): Promise<void>;
  updateTerminalTitle(this: RuntimeInteractiveMode): void;
  renderProjectTrustWarningIfNeeded(this: RuntimeInteractiveMode): void;
}

export function installDSCodeRuntimeBranding(): void {
  const prototype = InteractiveMode.prototype as unknown as RuntimeInteractivePrototype;
  if (prototype[PATCH_MARKER]) return;
  prototype[PATCH_MARKER] = true;

  const shutdown = prototype.shutdown;
  prototype.shutdown = async function (...args): Promise<void> {
    // Both paths emit session_shutdown(reason: "quit"); only interactive quit should clear 7577.
    stopInteractiveResume(this.sessionManager, args[0]?.fromSignal === true);
    const write = process.stdout.write;
    const sessionManager = this.sessionManager;
    const brandedWrite: typeof write = function (this: typeof process.stdout, chunk, ...writeArgs) {
      if (typeof chunk === "string") {
        // Pi assumes the launch directory is the workspace. DSCode may have changed it using -C.
        chunk = chunk.replace(/(To resume this session:(?:\s|\u001b\[[0-9;]*m)*)pi(?=\s|$)/u,
          (_match, hint: string) => `${hint}dscode -C ${quoteResumeDirectory(path.resolve(sessionManager.getCwd()))}`);
      }
      return Reflect.apply(write, this, [chunk, ...writeArgs]);
    };
    process.stdout.write = brandedWrite;
    try {
      await shutdown.apply(this, args);
    } finally {
      // Normal shutdown exits the process; restore if it returns or throws.
      if (process.stdout.write === brandedWrite) process.stdout.write = write;
    }
  };

  prototype.updateTerminalTitle = function (): void {
    const cwd = path.basename(this.sessionManager.getCwd());
    const session = this.sessionManager.getSessionName();
    this.ui.terminal.setTitle(session ? `DSCode — ${session} — ${cwd}` : `DSCode — ${cwd}`);
  };

  prototype.renderProjectTrustWarningIfNeeded = function (): void {
    const cwd = this.sessionManager.getCwd();
    if (this.settingsManager.isProjectTrusted() || !hasTrustRequiringProjectResources(cwd)) {
      return;
    }
    if (this.chatContainer.children.length > 0) {
      this.chatContainer.addChild(new Spacer(1));
    }
    this.chatContainer.addChild(
      new Text(
        "This project is not trusted. Project-local DSCode settings, packages, and extensions are disabled. Use /trust to save a decision, then restart DSCode.",
        1,
        0,
      ),
    );
  };
}

function quoteResumeDirectory(directory: string): string {
  // PowerShell doubles quotes inside a single-quoted string; POSIX shells close and reopen it.
  return `'${directory.replaceAll("'", process.platform === "win32" ? "''" : "'\\''")}'`;
}
