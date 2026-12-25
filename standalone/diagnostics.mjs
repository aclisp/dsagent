// Match the specific call site, not every warning with the same Bun code.
// Each entry accounts for at most one warning per build.
const knownWarnings = [
  // runtime.mjs registers bundled Bedrock and OAuth implementations.
  ["TS100064", "@earendil-works/pi-ai/dist/api/bedrock-converse-stream.lazy.js", "new URL(runtimeSpecifier, import.meta.url)"],
  ["TS100064", "@earendil-works/pi-ai/dist/auth/oauth/load.js", "new URL(runtimeSpecifier, import.meta.url)"],
  // These dynamic imports resolve Bun's built-in Node modules.
  ["TS100064", "@earendil-works/pi-ai/dist/auth/context.js", "const importNodeModule ="],
  ["TS100064", "@earendil-works/pi-ai/dist/env-api-keys.js", "const dynamicImport ="],
  // Explicit worker entry point and embedded package metadata in build.mjs.
  ["TS100082", "@earendil-works/pi-codemode/dist/runtime/host.js", "new Worker(options.workerUrl ?? defaultWorkerUrl()"],
  ["TS100174", "@earendil-works/pi-coding-agent/dist/config.js", 'existsSync(join(dir, "package.json"))'],
  // debug catches the missing optional color dependency.
  ["TS100151", "debug/src/node.js", "require('supports-color')"],
  // PowerShell switch patterns are intentionally compiled at runtime.
  ["TS100058", "packages/core/dist/dangerous-command/powershell.js", "const switches = parameterWords(args).filter(arg => new RegExp"],
  ["TS100058", "packages/core/dist/dangerous-command/powershell.js", "return switches.length === 1 && new RegExp"],
];

export function reportWarnings(logs, target, warn = console.warn) {
  const remaining = new Set(knownWarnings);
  let unexpected = 0;
  for (const { level, message, position } of logs) {
    if (level !== "warn") continue;
    const file = position?.file?.replaceAll("\\", "/") ?? "";
    const match = knownWarnings.find(([code, path, snippet]) =>
      message.startsWith(`${code}:`) && `/${file}`.endsWith(`/${path}`) && position?.lineText?.includes(snippet));
    const known = remaining.delete(match);
    if (!known) unexpected++;
    const location = file ? `${known ? match[1] : file}:${position.line}:${position.column} ` : "";
    warn(`[${target}] ${known ? "known" : "UNEXPECTED"} warning: ${location}${message}`);
  }
  warn(`[${target}] Bun warnings: ${knownWarnings.length - remaining.size} known, ${unexpected} unexpected`);
}
