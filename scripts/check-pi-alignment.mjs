import { execFileSync, execSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const piPackage = "@earendil-works/pi-coding-agent";
const piRepository = "https://github.com/earendil-works/pi.git";
const sections = ["dependencies", "devDependencies"];

function* declarations(manifests) {
  for (const [file, manifest] of manifests) {
    for (const section of sections) {
      for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
        yield { name, spec, source: `${file} (${section})` };
      }
    }
  }
}

export function findAlignmentProblems(local, upstream, catalogs) {
  const expected = new Map();
  for (const { name, spec, source } of declarations(upstream)) {
    if (!expected.has(name)) expected.set(name, new Map());
    expected.get(name).set(spec, source);
  }

  const problems = [];
  const reportedConflicts = new Set();
  for (const { name, spec, source } of declarations(local)) {
    const versions = expected.get(name);
    if (!versions) continue;
    if (versions.size > 1) {
      if (!reportedConflicts.has(name)) {
        const conflicts = [...versions].map(([version, origin]) => `${version} in ${origin}`);
        problems.push(`${name}: pi declares conflicting versions: ${conflicts.join(", ")}`);
        reportedConflicts.add(name);
      }
      continue;
    }

    const version = versions.keys().next().value;
    const actual = spec.startsWith("catalog:") ? catalogs[spec.slice("catalog:".length) || "default"]?.[name] : spec;
    if (actual !== version) {
      problems.push(`${source}: ${name} is ${actual ?? `missing from ${spec}`}; expected ${version}`);
    }
  }
  return problems;
}

function readPiManifests(tag) {
  const scratch = mkdtempSync(join(tmpdir(), "dscode-pi-alignment-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: scratch, encoding: "utf8", timeout: 120_000 });
    git("init", "--quiet");
    git("fetch", "--quiet", "--no-tags", "--depth=1", piRepository, `refs/tags/${tag}`);
    // Align with pi's root and library packages, not its separate apps or examples.
    const files = git("ls-tree", "-r", "--name-only", "FETCH_HEAD").trim().split("\n")
      .filter(file => /^(?:packages\/[^/]+\/)?package\.json$/.test(file));
    return files.map(file => [file, JSON.parse(git("show", `FETCH_HEAD:${file}`))]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function main() {
  const root = resolve(import.meta.dirname, "..");
  const options = { cwd: root, encoding: "utf8" };
  const catalogs = JSON.parse(execSync("pnpm config get catalogs --json", options));
  const version = catalogs.default?.[piPackage];
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version ?? "")) {
    throw new Error(`Pin ${piPackage} to an exact pi release in the default pnpm catalog.`);
  }
  const tag = `v${version}`;
  const projects = JSON.parse(execSync("pnpm --recursive list --depth -1 --json", options));
  const local = projects.map(({ path }) => {
    const file = join(path, "package.json");
    return [relative(root, file), JSON.parse(readFileSync(file, "utf8"))];
  });
  const upstream = readPiManifests(tag);
  if (!upstream.some(([, manifest]) => manifest.name === piPackage && manifest.version === version)) {
    throw new Error(`Pi ${tag} does not contain ${piPackage}@${version}.`);
  }

  const problems = findAlignmentProblems(local, upstream, catalogs);
  if (problems.length) throw new Error(`Pi dependency alignment failed for ${tag}:\n${problems.join("\n")}`);
  console.log(`DSCode dependencies match pi ${tag}.`);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
