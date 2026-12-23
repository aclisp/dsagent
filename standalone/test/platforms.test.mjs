import { expect, it } from "vitest";
import { buildPlan } from "../platforms.mjs";

const jit = [
  { platform: "darwin-arm64", target: "bun-darwin-arm64", aot: false },
  { platform: "linux-x64", target: "bun-linux-x64-baseline", aot: false },
  { platform: "windows-x64", target: "bun-windows-x64-baseline", aot: false },
];

it("keeps the default JIT build and release targets", () => {
  expect(buildPlan([], "darwin-arm64")).toEqual(jit);
  for (const build of jit) {
    expect(buildPlan(["--target", build.platform], "darwin-arm64")).toEqual([build]);
    if (build.platform !== "darwin-arm64") expect(buildPlan([], build.platform)).toEqual([build]);
  }
});

it.each(jit)("only builds native AOT on $platform", ({ platform }) => {
  const native = [{ platform, target: `bun-${platform}`, aot: true }];
  expect(buildPlan(["--aot"], platform)).toEqual(native);
  expect(buildPlan(["--target", platform, "--aot"], platform)).toEqual(native);
  expect(buildPlan(["--aot", "--target", platform], platform)).toEqual(native);
  for (const other of jit) {
    if (other.platform !== platform) {
      expect(() => buildPlan(["--aot", "--target", other.platform], platform)).toThrow(/native build/);
    }
  }
});

it("rejects invalid flags and unsupported hosts before building", () => {
  for (const args of [["--aot", "--aot"], ["--trim"], ["--target"], ["--target", "linux-arm64"]]) {
    expect(() => buildPlan(args, "darwin-arm64")).toThrow(/Usage/);
  }
  expect(() => buildPlan(["--aot"], "linux-arm64")).toThrow(/Unsupported/);
  expect(() => buildPlan(["--target", "darwin-arm64"], "linux-x64")).toThrow(/ad-hoc signature/);
});
