export const targets = {
  "darwin-arm64": "bun-darwin-arm64",
  "linux-x64": "bun-linux-x64-baseline",
  "windows-x64": "bun-windows-x64-baseline",
};

export function hostPlatform() {
  return `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
}

export function buildPlan(args, host = hostPlatform()) {
  if (!Object.hasOwn(targets, host)) {
    throw new Error(`Unsupported standalone build host ${host}; supported: ${Object.keys(targets).join(", ")}.`);
  }
  const rest = [...args];
  const aot = rest[0] === "--aot" || rest.at(-1) === "--aot";
  if (rest[0] === "--aot") rest.shift();
  else if (aot) rest.pop();
  if (rest.length && (rest.length !== 2 || rest[0] !== "--target" || !Object.hasOwn(targets, rest[1]))) {
    throw new Error(`Usage: bun standalone/build.mjs [--aot] [--target ${Object.keys(targets).join("|")}]`);
  }
  const requested = rest[1];
  if (aot) {
    if (requested && requested !== host) throw new Error(`AOT requires a native build: run on ${requested}, not ${host}.`);
    // Use the host Bun runtime, not a cross-compilation download of the x64 baseline runtime.
    return [{ platform: host, target: `bun-${host}`, aot: true }];
  }
  if (requested === "darwin-arm64" && host !== "darwin-arm64") {
    throw new Error("Build the macOS target on macOS to apply its required ad-hoc signature.");
  }
  const platforms = requested ? [requested] : host === "darwin-arm64" ? Object.keys(targets) : [host];
  return platforms.map(platform => ({ platform, target: targets[platform], aot: false }));
}

export function binaryName(name, platform = process.platform) {
  return platform === "win32" || platform.startsWith("windows-") ? `${name}.exe` : name;
}
