import { chmodSync, existsSync, mkdirSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { containsCheckoutPath } from "./checkout-path.mjs";
import { webAssetPaths } from "./web-assets.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const piDist = path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
const aiDist = path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai")));
const mcpDist = path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-mcp")));
const tuiDist = path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-tui")));
const codemodeDist = realpathSync(path.resolve(piDist, "../../pi-codemode/dist"));

/** Also used by the isolated startup benchmark, so it measures the production builder. */
export async function buildCliBundle({
  outdir = path.join(root, "dist/bundle"),
  coreDist = path.join(root, "packages/core/dist"),
  entryPoints = { cli: path.join(root, "dist/cli.js") },
} = {}) {
  // proxy-agent-negotiate loads optional native kerberos only for Negotiate
  // authentication. Keep its lazy import and upstream missing-package error.
  const externalPackages = new Set(["@napi-rs/keyring", "bufferutil", "utf-8-validate", "supports-color", "kerberos"]);
  // All chunks live beside the entrypoint. Module-relative assets and lazy
  // implementations therefore have one deterministic base after code splitting.
  const origins = new Map([
    [piDist, ["piOrigin", "@earendil-works/pi-coding-agent"]],
    [aiDist, ["aiOrigin", "@earendil-works/pi-ai"]],
    [mcpDist, ["mcpOrigin", "@earendil-works/pi-mcp"]],
    [tuiDist, ["tuiOrigin", "@earendil-works/pi-tui"]],
    [codemodeDist, ["codemodeOrigin", "@earendil-works/pi-codemode"]],
  ]);
  const options = {
    absWorkingDir: root,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node26",
    minifySyntax: true,
    minifyWhitespace: true,
    sourcemap: false,
    legalComments: "eof",
    metafile: true,
    tsconfigRaw: { compilerOptions: {} },
    define: { PI_BUNDLED_NODE: "true" },
    external: [...externalPackages],
    banner: { js: 'import { createRequire as __bundleRequire } from "node:module"; const require = __bundleRequire(import.meta.url);' },
    plugins: [{
      name: "dscode-cli-runtime",
      setup(context) {
        // The retained unbundled launcher uses the same emitted lazy feature.
        // Always resolve the source here, including on subsequent bundle runs.
        context.onResolve({ filter: /\/web-continuation\.js$/ }, args => {
          if (args.importer === path.join(root, "dist/cli.js")) return { path: path.join(root, "src/web-continuation.ts") };
        });
        context.onResolve({ filter: /\/channel-cli\.js$/ }, args => {
          if (args.importer === path.join(root, "dist/cli.js")) return { path: path.join(root, "src/channel-cli.ts") };
        });
        context.onResolve({ filter: /^dscode-bundle-origins$/ }, () => ({ path: "origins", namespace: "dscode" }));
        context.onLoad({ filter: /^origins$/, namespace: "dscode" }, () => ({
          contents: `import { createRequire } from "node:module";
            import { pathToFileURL } from "node:url";
            ${[...origins.values()].filter(([name]) => name !== "codemodeOrigin").map(([name, pkg]) => `export const ${name} = import.meta.resolve(${JSON.stringify(pkg)});`).join("\n")}
            export const piRequire = createRequire(piOrigin);
            export function resolvePiDependency(name) { return pathToFileURL(piRequire.resolve(name)).href; }
            export const codemodeOrigin = new URL("../../pi-codemode/dist/index.js", piOrigin).href;`,
          loader: "js",
        }));
        // Adaptations from pi's build-coding-agent-bundle.mjs: preserve virtual
        // extension modules, defer jiti's transform, and normalize the CJS export.
        context.onResolve({ filter: /^jiti\/static$/ }, () => ({ path: "jiti", namespace: "dscode" }));
        context.onLoad({ filter: /^jiti$/, namespace: "dscode" }, () => ({
          contents: `import { piRequire } from "dscode-bundle-origins";
            let implementation;
            export function createJiti(...args) { implementation ??= piRequire("jiti").createJiti; return implementation(...args); }`,
          loader: "js",
        }));
        context.onResolve({ filter: /^https-proxy-agent$/ }, args => {
          if (args.kind === "dynamic-import") return { path: args.path, namespace: "proxy-export", pluginData: path.dirname(args.importer) };
        });
        context.onLoad({ filter: /.*/, namespace: "proxy-export" }, args => ({
          contents: 'export { HttpsProxyAgent } from "https-proxy-agent";', loader: "js", resolveDir: args.pluginData,
        }));
        context.onLoad({ filter: /\.js$/ }, args => {
          // Continuation uses Fastify's disabled logger. Pino's optional worker
          // transport loader needs external files and has no role in this CLI.
          if (/[/\\]pino[/\\]lib[/\\]transport\.js$/.test(args.path)) {
            return { contents: 'module.exports = function () { throw new Error("Worker log transports are unavailable in TUI Web continuation"); };', loader: "js" };
          }
          if (args.path === path.join(root, "packages/web-ui/dist/web-assets.js")) {
            const assets = Object.fromEntries(Object.entries(webAssetPaths(root)).map(([name, file]) => [name, readFileSync(file).toString("base64")]));
            return { contents: `const assets = ${JSON.stringify(assets)}; export async function readWebAsset(name) { if (!(name in assets)) throw new Error("Unknown Web asset: " + name); return Buffer.from(assets[name], "base64"); }`, loader: "js" };
          }
          // The worker URL must refer to our emitted worker, not pi's original.
          if (args.path === path.join(piDist, "utils/image-resize.js")) return;
          let contents = readFileSync(args.path, "utf8");
          if (args.path === path.join(piDist, "config.js")) {
            const specifier = "resolveCodemodeWorkerSpecifier(runtime, import.meta.url)";
            if (!contents.includes(specifier)) throw new Error("Pi codemode worker path changed; review the bundle adapter");
            contents = contents.replace(specifier, "resolveCodemodeWorkerSpecifier(runtime, __codemodeBundleUrl)");
          }
          if (!contents.includes("import.meta.url")) return;
          if (args.path.startsWith(`${coreDist}${path.sep}`)) {
            const relative = path.relative(outdir, args.path).split(path.sep).join("/");
            return { contents: contents.replaceAll("import.meta.url", `new URL(${JSON.stringify(relative)}, import.meta.url).href`), loader: "js" };
          }
          for (const [directory, [origin]] of origins) {
            if (!args.path.startsWith(`${directory}${path.sep}`)) continue;
            const relative = `./${path.relative(directory, args.path).split(path.sep).join("/")}`;
            contents = contents.replaceAll("import.meta.url", `new URL(${JSON.stringify(relative)}, ${origin}).href`);
            let imports = origin;
            if (args.path === path.join(piDist, "utils/photon.js")) {
              // Resolve the native module from its declaring dependency. This
              // works with both pnpm's strict layout and a relocated npm install.
              const specifier = 'import("@silvia-odwyer/photon-node")';
              if (!contents.includes(specifier)) throw new Error("Pi Photon loader changed; review the bundle adapter");
              contents = contents.replace(specifier, 'import(resolvePiDependency("@silvia-odwyer/photon-node"))');
              imports += ", resolvePiDependency";
            }
            const workerBase = args.path === path.join(piDist, "config.js") ? "const __codemodeBundleUrl = import.meta.url;\n" : "";
            return { contents: `import { ${imports} } from "dscode-bundle-origins";\n${workerBase}${contents}`, loader: "js" };
          }
          throw new Error(`Unreviewed module-relative runtime path: ${args.path}`);
        });
      },
    }],
  };
  mkdirSync(outdir, { recursive: true });
  const manifestPath = path.join(outdir, "manifest.json");
  const previousFiles = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, "utf8")).files ?? []
    : [];
  const main = await build({ ...options, entryPoints: {
    ...entryPoints,
    "web-continuation": path.join(root, "src/web-continuation.ts"),
    "channel-cli": path.join(root, "src/channel-cli.ts"),
  }, outdir, splitting: true, chunkNames: "[name]-[hash]" });
  const lazy = await build({
    ...options,
    entryPoints: {
      ...Object.fromEntries(["anthropic", "github-copilot", "kimi-coding", "meta", "openai-chatgpt", "openai-codex", "openrouter", "radius", "xai"].map(name => [name, path.join(aiDist, `auth/oauth/${name}.js`)])),
      "bedrock-converse-stream": path.join(aiDist, "api/bedrock-converse-stream.js"),
      "image-resize-worker": path.join(piDist, "utils/image-resize-worker.js"),
    },
    outdir,
    splitting: false,
  });
  // Pi loads this worker from a data: URL so it survives updates. It cannot
  // resolve import.meta.url, require(), or imports outside Node's builtins.
  const codemodeWorker = await build({
    ...options,
    banner: undefined,
    entryPoints: { "codemode-worker": path.join(piDist, "extensions/codemode/worker.js") },
    outdir,
    splitting: false,
  });
  for (const [file, output] of Object.entries(codemodeWorker.metafile.outputs)) {
    if (output.imports.some(item => item.kind !== "import-statement" || !isBuiltin(item.path))) {
      throw new Error("Codemode worker must only import Node builtins");
    }
    if (readFileSync(path.resolve(root, file), "utf8").includes("import.meta")) {
      throw new Error("Codemode worker must not use import.meta");
    }
  }
  const outputs = new Set();
  let bytes = 0;
  for (const meta of [main.metafile, lazy.metafile, codemodeWorker.metafile]) {
    for (const [inputPath, input] of Object.entries(meta.inputs)) {
      for (const item of input.imports) {
        // esbuild uses <runtime> for require.cache/main, not a package import.
        if (item.external && item.path !== "<runtime>" && !isBuiltin(item.path) && !externalPackages.has(item.path)) throw new Error(`Unexpected external import: ${item.path} in ${inputPath}`);
      }
    }
    for (const [file, value] of Object.entries(meta.outputs)) {
      const absolute = path.resolve(root, file);
      outputs.add(path.basename(absolute));
      bytes += value.bytes;
      if (containsCheckoutPath(readFileSync(absolute, "utf8"), root)) throw new Error(`Bundle contains a checkout path: ${file}`);
    }
  }
  // Remove only stale generated JS chunks, never the retained unbundled CLI.
  for (const file of previousFiles) {
    if (path.basename(file) === file && file.endsWith(".js") && !outputs.has(file)) rmSync(path.join(outdir, file), { force: true });
  }
  for (const name of Object.keys(entryPoints)) chmodSync(path.join(outdir, `${name}.js`), 0o755);
  const summary = { bytes, mainInputs: Object.keys(main.metafile.inputs).length, outputFiles: outputs.size };
  writeFileSync(manifestPath, `${JSON.stringify({ ...summary, files: [...outputs] }, null, 2)}\n`);
  if (outdir === path.join(root, "dist/bundle")) {
    writeFileSync(path.join(root, "dist/web-continuation.js"), 'export { startWebContinuation } from "./bundle/web-continuation.js";\n');
    writeFileSync(path.join(root, "dist/channel-cli.js"), 'export { runChannelCli } from "./bundle/channel-cli.js";\n');
  }
  console.log(`Bundled CLI: ${summary.mainInputs} modules, ${(bytes / 1024 / 1024).toFixed(1)} MiB, ${summary.outputFiles} files`);
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildCliBundle();
