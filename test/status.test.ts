import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { formatStatusReport, summarizeSessionUsage } from "../packages/core/src/status.ts";

function usage(input: number, output: number, cacheRead = 0, cacheWrite = 0): Usage {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: {
      input: input / 1_000_000,
      output: output / 1_000_000,
      cacheRead: cacheRead / 10_000_000,
      cacheWrite: 0,
      total: (input + output) / 1_000_000 + cacheRead / 10_000_000,
    },
  };
}

describe("/status", () => {
  const entries = [
    {
      type: "message",
      message: { role: "assistant", usage: usage(2_000, 500, 8_000) },
    },
    {
      type: "message",
      message: { role: "assistant", usage: usage(1_000, 250, 19_000) },
    },
    { type: "compaction", usage: usage(200, 100, 0, 300) },
  ] as unknown as SessionEntry[];

  it("summarizes cumulative use and the latest prompt cache rate", () => {
    const summary = summarizeSessionUsage(entries);
    expect(summary.input).toBe(3_200);
    expect(summary.output).toBe(850);
    expect(summary.cacheRead).toBe(27_000);
    expect(summary.latestCacheHitRate).toBe(95);
  });

  it("explains the stats that are hidden from the default footer", () => {
    const report = formatStatusReport({
      provider: "deepseek",
      model: "deepseek-v4-flash",
      transport: "responses",
      effort: "max",
      permission: "auto",
      sandbox: "Seatbelt workspace-write",
      network: false,
      cwd: "/work/dscode",
      branch: "main",
      context: { tokens: 59_000, contextWindow: 1_000_000, percent: 5.9 },
      entries,
    });
    expect(report).toContain("95.0% latest hit");
    expect(report).toContain("59k / 1.0M");
    expect(report).toContain("tokens     31k total · 3.2k uncached input · 850 output");
    expect(report).toContain("cost       $0.007");
    expect(report).toContain("network blocked");
  });

  it("includes cache-warming usage without replacing the latest conversation cache rate", () => {
    const warmUsage = usage(100, 1, 9_900);
    const summary = summarizeSessionUsage([...entries, {
      type: "usage", id: "warm", parentId: null, timestamp: new Date(0).toISOString(),
      kind: "cache_warm", provider: "test", model: "test", usage: warmUsage,
    }]);
    const previous = summarizeSessionUsage(entries);
    expect(summary.input).toBe(previous.input + 100);
    expect(summary.output).toBe(previous.output + 1);
    expect(summary.cacheRead).toBe(previous.cacheRead + 9_900);
    expect(summary.cost).toBeCloseTo(previous.cost + warmUsage.cost.total);
    expect(summary.latestCacheHitRate).toBe(95);
  });
});
