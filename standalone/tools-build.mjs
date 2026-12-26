// Release downloads happen only on the build host. Never resolve "latest".
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { binaryName } from "./platforms.mjs";

export const toolVersions = { fd: "10.5.2", rg: "15.2.0" };
const checksums = {
  "darwin-arm64": {
    fd: "81bf98a16d3d7230e4a9123fcede243d71ea31a577113476ed43f1cdf4773162",
    rg: "3750b2e93f37e0c692657da574d7019a101c0084da05a790c83fd335bad973e4",
  },
  "linux-x64": {
    fd: "7e2d07fa2b8807642aaec67b7e2972a9fbe4db26fcb340a7372392db42b26694",
    rg: "33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c",
  },
  "windows-x64": {
    fd: "7edac75ef96b7e9a01ebb251a21ee86ea365a09adcfb865f1ec3346a906153b6",
    rg: "71b2fef860abe467217a538ff31de02f5258807c0129f771846f87bd029aafc5",
  },
};
const triples = {
  "darwin-arm64": "aarch64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-musl",
  "windows-x64": "x86_64-pc-windows-msvc",
};

export async function prepareTools(platform, work) {
  const triple = triples[platform];
  if (!checksums[platform]) throw new Error(`Unsupported tool platform: ${platform}`);
  const extension = platform.startsWith("windows-") ? "zip" : "tar.gz";
  const assets = {};
  for (const tool of ["fd", "rg"]) {
    const version = toolVersions[tool];
    const name = tool === "fd" ? `fd-v${version}-${triple}` : `ripgrep-${version}-${triple}`;
    const repo = tool === "fd" ? "sharkdp/fd" : "BurntSushi/ripgrep";
    const tag = tool === "fd" ? `v${version}` : version;
    const filename = `${name}.${extension}`;
    const url = `https://github.com/${repo}/releases/download/${tag}/${filename}`;
    // A pre-populated directory supports fully offline builds and private mirrors.
    const bytes = process.env.DSCODE_TOOL_ARCHIVES
      ? await fs.readFile(path.join(process.env.DSCODE_TOOL_ARCHIVES, filename))
      : await download(url);
    if (createHash("sha256").update(bytes).digest("hex") !== checksums[platform][tool]) {
      throw new Error(`Checksum mismatch: ${filename}`);
    }
    const archive = path.join(work, filename);
    await fs.writeFile(archive, bytes);
    const licenses = tool === "fd" ? ["LICENSE-APACHE", "LICENSE-MIT"] : ["COPYING", "LICENSE-MIT", "UNLICENSE"];
    const executable = binaryName(tool, platform);
    const members = [executable, ...licenses].map(file => `${name}/${file}`);
    if (extension === "zip" && process.platform !== "win32") {
      execFileSync("unzip", ["-q", archive, ...members, "-d", work]);
    } else {
      // Prefer Windows' bsdtar over Git Bash's tar, which cannot extract ZIPs.
      const tar = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
      execFileSync(tar, [extension === "zip" ? "-xf" : "-xzf", archive, "-C", work, ...members]);
    }
    assets[`tools/${tool}`] = path.join(work, name, executable);
    const notices = await Promise.all(licenses.map(async file => `${file}\n\n${await fs.readFile(path.join(work, name, file), "utf8")}`));
    const notice = path.join(work, `${tool}-LICENSES.txt`);
    await fs.writeFile(notice, `${repo} ${version}\n${url}\n\n${notices.join("\n\n")}`);
    assets[`tools/${tool}-LICENSES.txt`] = notice;
  }
  return assets;
}

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Tool download failed (${response.status}): ${url}`);
  return Buffer.from(await response.arrayBuffer());
}
