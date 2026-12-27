import { randomUUID } from "node:crypto";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { createMessageMapper, type AgentMessage, type HttpSessionMessage } from "./session-messages.ts";

const PAGE_BYTES = 256 * 1024;

export interface HistoryQuery {
  limit?: string;
  before?: string;
  after?: string;
}

export function validHistoryQuery({ limit, before, after }: HistoryQuery): boolean {
  return (limit === undefined || (typeof limit === "string" && /^(?:[1-9]|[1-9]\d|100)$/.test(limit)))
    && (before === undefined || after === undefined)
    && [before, after].every(value => value === undefined || (typeof value === "string" && value.length > 0 && value.length <= 128));
}

/**
 * A cursor names a gap in the visible transcript, not a timestamp or a page
 * number. Pi appends completed message objects; compaction, branching and
 * reload can replace the prefix. Never reuse offsets across those changes.
 */
export class SessionHistory {
  private epoch = randomUUID();
  private messages: AgentMessage[] = [];
  private boundaries = [0];

  update(source: readonly AgentMessage[]): this {
    const messages = source.filter(message => message.role === "user" || message.role === "assistant"
      || message.role === "toolResult" || message.role === "compactionSummary");
    if (this.messages.some((message, i) => message !== messages[i])) this.epoch = randomUUID();
    this.messages = messages;
    this.boundaries = [0];
    for (let i = 1; i < messages.length; i++) {
      const role = messages[i]!.role;
      if (role === "user" || role === "compactionSummary") this.boundaries.push(i);
    }
    if (messages.length) this.boundaries.push(messages.length);
    return this;
  }

  private cursor(index: number): string {
    return `${this.epoch}.${this.boundaries[index]}`;
  }

  private index(cursor: string): number {
    const offset = Number(cursor.split(".")[1]);
    const index = this.boundaries.indexOf(offset);
    return index >= 0 && this.cursor(index) === cursor ? index : -1;
  }

  get end(): string { return this.cursor(this.boundaries.length - 1); }

  // The stream can only commit one uninterrupted user turn. A command
  // may instead produce no persisted messages, leaving the cursor in place.
  follows(start: string): boolean {
    const last = this.boundaries.length - 2;
    return start === this.end || (last >= 0 && start === this.cursor(last)
      && this.messages[this.boundaries[last]!]!.role === "user");
  }

  page(query: HistoryQuery, branch: () => readonly SessionEntry[], activeStart?: string) {
    const limit = Number(query.limit ?? 10);
    const last = this.boundaries.length - 1;
    const anchor = query.before ?? query.after;
    const index = anchor === undefined ? last : this.index(anchor);
    const reset = index < 0;
    const forward = query.after !== undefined && !reset;
    let start = reset ? last : index;
    let end = start;
    // A turn may have been accepted before its user message was appended.
    const stable = activeStart === undefined || activeStart === this.end ? last : Math.max(0, last - 1);
    const turns: HttpSessionMessage[][] = [];
    let map: ReturnType<typeof createMessageMapper> | undefined;
    let bytes = 0;
    while (turns.length < limit && (forward ? end < last : start > 0)) {
      const i = forward ? end : start - 1;
      map ??= createMessageMapper(branch());
      const turn = map(this.messages.slice(this.boundaries[i], this.boundaries[i + 1]));
      // Trimming the DOM can move the oldest visible turn into the middle of a page.
      if (turn[0]?.role === "user") turn[0].cursor = this.cursor(i);
      bytes += Buffer.byteLength(JSON.stringify(turn));
      if (turns.length && bytes > PAGE_BYTES) break;
      turns.push(turn);
      if (forward) end++;
      else start--;
      if (bytes >= PAGE_BYTES) break;
    }
    if (!forward) turns.reverse();
    return {
      messages: turns.flat(),
      page: {
        before: this.cursor(start), after: this.cursor(Math.min(end, stable)),
        hasEarlier: start > 0, hasLater: end < last, reset,
        mutableFrom: end > stable ? this.boundaries[stable]! - this.boundaries[start]! : null,
      },
    };
  }
}
