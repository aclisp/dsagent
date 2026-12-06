import type { AgentToolResult, CodemodeToolDetails, ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, Text } from "@earendil-works/pi-tui";
import { oneLine, renderToolCall, toolResultText } from "./tool-ui.ts";

const CODEMODE_TITLE = "Run script";

function callSummary(calls: CodemodeToolDetails["calls"]): string {
  const counts = new Map<string, number>();
  for (const { name } of calls) counts.set(name, (counts.get(name) ?? 0) + 1);
  const groups = [...counts].map(([name, count]) => count === 1 ? name : `${name} × ${count}`);
  return oneLine(groups.join(", "), 56);
}

function scriptError(result: AgentToolResult<unknown>): string | undefined {
  const output = toolResultText(result);
  // Pi appends this section after any output the script produced before failing.
  const marker = /(?:^|\n)Script error:\s*([^\n]+)/g;
  const message = [...output.matchAll(marker)].at(-1)?.[1]
    ?? output.replace(/^Script failed\nWall time [^\n]+\nOutput:\n/, "").trimStart().split("\n", 1)[0];
  return message ? oneLine(message, 80) : undefined;
}

export const compactCodemodeRenderer: ToolRendererResolver = (name, next) => {
  const upstream = next();
  const renderCall = upstream?.renderCall;
  const renderResult = upstream?.renderResult;
  if (name !== "codemode" || !renderCall || !renderResult) return upstream;
  return {
    ...upstream,
    renderShell: "self",
    renderCall(args, theme, context) {
      const code = (args as { code?: unknown } | undefined)?.code;
      if (!context.expanded && (code == null || typeof code === "string")) {
        return renderToolCall(CODEMODE_TITLE, undefined, theme, context);
      }
      // Never pass our compact Text to Pi as its reusable Container.
      const view = renderCall(args, theme, { ...context, lastComponent: context.lastComponent instanceof Container ? context.lastComponent : undefined });
      if (view instanceof Container) {
        const title = view.children[0];
        if (title instanceof Text && stripTerminalSequences(title.render(name.length).join("\n")) === name) {
          view.children[0] = renderToolCall(CODEMODE_TITLE, undefined, theme, context);
        }
      }
      return view;
    },
    renderResult(result: AgentToolResult<CodemodeToolDetails | undefined>, options, theme, context) {
      // If the user collapsed a live native view, let Pi settle its progress timer on completion.
      if (options.expanded || (context.state.nativeProgress && !options.isPartial)) {
        context.state.nativeProgress = options.isPartial;
        const view = renderResult(result, options, theme, { ...context, lastComponent: context.lastComponent instanceof Container ? context.lastComponent : undefined });
        if (options.expanded) return view;
      }
      const calls = result.details?.calls ?? [];
      const running = calls.filter(call => call.status === "running").length;
      const failed = calls.find(call => call.status === "error" || call.status === "cancelled");
      const error = (context.isError && scriptError(result)) || (failed && oneLine(failed.error || failed.status, 80));
      const progress = options.isPartial ? (running ? `${running} running` : "running") : !calls.length && !context.isError ? "completed" : undefined;
      const dim = (part: string | undefined) => part ? theme.fg("dim", part) : undefined;
      const summary = [
        dim(callSummary(calls)),
        dim(progress),
        error ? theme.fg("error", error) : context.isError ? theme.fg("error", "failed") : undefined,
        dim(context.durationMs !== undefined ? `${(context.durationMs / 1000).toFixed(1)}s` : undefined),
        dim(`${context.keyText("app.tools.expand")} to expand`),
      ].filter(Boolean).join(theme.fg("dim", " · "));
      return new Text(theme.fg("dim", "  └ ") + summary, 0, 0);
    },
  };
};
