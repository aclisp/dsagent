import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

interface CompletedExecution {
  user: SessionMessageEntry;
  final: SessionMessageEntry;
  durationMs: number;
}

/** Use entry timestamps: assistant message timestamps can precede streaming. */
export function findCompletedExecutions(entries: readonly SessionEntry[]): CompletedExecution[] {
  const completed: CompletedExecution[] = [];
  let user: SessionMessageEntry | undefined;
  let last: SessionMessageEntry | undefined;
  const finish = (): void => {
    if (!user || !last || last.message.role !== "assistant") return;
    const message = last.message;
    if (
      message.stopReason !== "stop" ||
      !message.content?.some((part) => part.type === "text" && part.text.trim()) ||
      message.content.some((part) => part.type === "toolCall")
    ) return;
    const durationMs = Date.parse(last.timestamp) - Date.parse(user.timestamp);
    if (Number.isFinite(durationMs) && durationMs >= 0) completed.push({ user, final: last, durationMs });
  };
  for (const entry of entries) {
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      finish();
      user = last = undefined;
    } else if (entry.type === "message") {
      if (entry.message.role === "user") {
        finish();
        user = entry;
        last = undefined;
      } else if (entry.message.role === "assistant" || entry.message.role === "toolResult") {
        last = entry;
      }
    }
  }
  finish();
  return completed;
}
