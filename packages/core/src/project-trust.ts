import path from "node:path";
import type { ExtensionAPI, ProjectTrustContext, ProjectTrustEventResult } from "@earendil-works/pi-coding-agent";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { getDSCodeAgentDir } from "./auth.ts";

export function registerDSCodeProjectTrust(
  pi: ExtensionAPI,
  agentDir = getDSCodeAgentDir(),
  onDecision?: (cwd: string, trusted: boolean) => void,
): void {
  pi.on("project_trust", async (event, ctx): Promise<ProjectTrustEventResult> => {
    const result = await askDSCodeProjectTrust(event.cwd, ctx, agentDir);
    if (result.trusted !== "undecided") onDecision?.(event.cwd, result.trusted === "yes");
    return result;
  });
}

export async function askDSCodeProjectTrust(
  cwd: string,
  ctx: Pick<ProjectTrustContext, "hasUI" | "ui">,
  agentDir = getDSCodeAgentDir(),
): Promise<ProjectTrustEventResult> {
  const store = new ProjectTrustStore(agentDir);
  const saved = store.get(cwd);
  if (saved !== null) return { trusted: saved ? "yes" : "no" };
  if (!ctx.hasUI) return { trusted: "no" };

  const parent = path.dirname(cwd);
  const parentChoice = parent === cwd ? undefined : `Trust parent folder (${parent})`;
  const options = [
    "Trust this project",
    ...(parentChoice ? [parentChoice] : []),
    "Trust for this session only",
    "Do not trust this project",
    "Do not trust for this session only",
  ];
  const choice = await ctx.ui.select(
    [
      "Trust this DSCode project?",
      cwd,
      "",
      "Trusted projects may load local settings, instructions, skills, hooks, MCP servers, packages, extensions, and scheduled tasks.",
    ].join("\n"),
    options,
    { blockedKind: "permission" },
  );

  if (choice === "Trust this project") return { trusted: "yes", remember: true };
  if (choice === parentChoice && parentChoice) {
    try {
      store.setMany([
        { path: parent, decision: true },
        { path: cwd, decision: null },
      ]);
      return { trusted: "yes" };
    } catch (error) {
      ctx.ui.notify(`Could not save project trust: ${(error as Error).message}`, "error");
      return { trusted: "no" };
    }
  }
  if (choice === "Trust for this session only") return { trusted: "yes" };
  if (choice === "Do not trust this project") return { trusted: "no", remember: true };
  return { trusted: "no" };
}
