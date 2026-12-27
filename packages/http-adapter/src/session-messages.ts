import { findCompletedExecutions } from "@aclisp/dsagent-core/session-runtime";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, NestedToolCalls, TextContent, ThinkingContent, ToolCall } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { getArtifactCommandDetails, type ArtifactCommandDetails } from "./artifact-command.ts";

export type { AgentMessage };

export interface HttpMessageText {
  type: "text";
  text: string;
}

export interface HttpMessageToolCall {
  type: "toolCall";
  id: string;
  name: string;
  arguments: unknown;
}

export type HttpSessionMessage =
  | { role: "user"; timestamp: number; content: HttpMessageText[]; cursor?: string }
  | {
      role: "assistant";
      timestamp: number;
      content: Array<HttpMessageText | HttpMessageToolCall>;
      turnDurationMs?: number;
    }
  | {
      role: "toolResult";
      timestamp: number;
      toolCallId: string;
      toolName: string;
      isError: boolean;
      nestedCalls?: NestedToolCalls;
      artifact?: ArtifactCommandDetails;
      content: HttpMessageText[];
    }
  | { role: "compactionSummary"; timestamp: number; summary: string };

/**
 * Map the live agent transcript to the HTTP history shape. Thinking and image
 * content are omitted; non-chat roles (bashExecution, custom, branchSummary)
 * are dropped.
 */
export function toHttpSessionMessages(
  messages: readonly AgentMessage[],
  branch: readonly SessionEntry[] = [],
): HttpSessionMessage[] {
  return createMessageMapper(branch)(messages);
}

/** Index durations once, even when measuring several whole turns for a page. */
export function createMessageMapper(branch: readonly SessionEntry[]) {
  const completedByReply = new Map(findCompletedExecutions(branch).map((execution) => [execution.final.message, execution]));
  return (messages: readonly AgentMessage[]) => mapMessages(messages, completedByReply);
}

function mapMessages(
  messages: readonly AgentMessage[],
  completedByReply: ReadonlyMap<AgentMessage, ReturnType<typeof findCompletedExecutions>[number]>,
): HttpSessionMessage[] {
  const result: HttpSessionMessage[] = [];
  let user: AgentMessage | undefined;
  for (const message of messages) {
    switch (message.role) {
      case "user":
        user = message;
        result.push({
          role: "user",
          timestamp: message.timestamp,
          content:
            typeof message.content === "string"
              ? [{ type: "text", text: message.content }]
              : textBlocks(message.content),
        });
        break;
      case "assistant": {
        const execution = completedByReply.get(message);
        result.push({
          role: "assistant",
          timestamp: message.timestamp,
          content: assistantBlocks(message.content),
          // Only attach it when both endpoints are still in the visible transcript.
          ...(execution && execution.user.message === user ? { turnDurationMs: execution.durationMs } : {}),
        });
        break;
      }
      case "toolResult": {
        const artifact = message.toolName === "exec_command" && !message.isError
          ? getArtifactCommandDetails(message.details)
          : undefined;
        result.push({
          role: "toolResult",
          timestamp: message.timestamp,
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          isError: message.isError,
          ...(message.nestedCalls ? { nestedCalls: message.nestedCalls } : {}),
          ...(artifact ? { artifact } : {}),
          content: textBlocks(message.content),
        });
        break;
      }
      case "compactionSummary":
        user = undefined;
        result.push({
          role: "compactionSummary",
          timestamp: message.timestamp,
          summary: message.summary,
        });
        break;
      case "branchSummary":
        user = undefined;
        break;
      default:
        break;
    }
  }
  return result;
}

function textBlocks(blocks: ReadonlyArray<TextContent | ImageContent>): HttpMessageText[] {
  const result: HttpMessageText[] = [];
  for (const block of blocks) {
    if (block.type === "text") result.push({ type: "text", text: block.text });
  }
  return result;
}

function assistantBlocks(
  blocks: ReadonlyArray<TextContent | ThinkingContent | ToolCall>,
): Array<HttpMessageText | HttpMessageToolCall> {
  const result: Array<HttpMessageText | HttpMessageToolCall> = [];
  for (const block of blocks) {
    if (block.type === "text") result.push({ type: "text", text: block.text });
    else if (block.type === "toolCall") {
      result.push({ type: "toolCall", id: block.id, name: block.name, arguments: block.arguments });
    }
  }
  return result;
}
