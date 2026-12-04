import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { isStandalone } from "./distribution.ts";

/** Apply the CLI home override before any profile reads or workspace changes. */
export function applyDSCodeAgentDirArg(argv: string[]): string[] {
  const args: string[] = [];
  let directory: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      args.push(...argv.slice(i));
      break;
    }
    if (arg !== "--agent-dir" && !arg.startsWith("--agent-dir=")) {
      args.push(arg);
      continue;
    }
    const separated = arg === "--agent-dir";
    const value = separated ? argv[++i] : arg.slice("--agent-dir=".length);
    if (!value || (separated && value.startsWith("-"))) throw new Error("--agent-dir requires a directory");
    directory = value;
  }
  if (directory !== undefined) process.env.DSCODE_HOME = resolveHomePath(directory);
  return args;
}

export function getDSCodeHome(): string {
  return resolveHomePath(process.env.DSCODE_HOME ?? path.join(os.homedir(), ".dscode"));
}

export function getDSCodeSessionsDir(): string {
  return resolveHomePath(
    process.env.DSCODE_SESSIONS_DIR ?? path.join(getDSCodeHome(), "sessions"),
  );
}

export function getDSCodeArchivedSessionsDir(): string {
  return resolveHomePath(
    process.env.DSCODE_ARCHIVED_SESSIONS_DIR ?? path.join(getDSCodeHome(), "archived_sessions"),
  );
}

/** Configure the underlying runtime to use DSCode-owned paths only. */
export async function initializeDSCodeHome(): Promise<string> {
  const home = getDSCodeHome();
  const sessions = getDSCodeSessionsDir();
  process.env.PI_CODING_AGENT_DIR = home;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessions;

  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  await fs.chmod(home, 0o700).catch(() => undefined);
  if (!isStandalone && process.env.DSCODE_HOME === undefined) {
    for (const file of ["auth.json", "settings.json", "trust.json"]) {
      await fs.chmod(path.join(home, file), 0o600).catch(() => undefined);
    }
  }
  await fs.mkdir(sessions, { recursive: true, mode: 0o700 });
  await fs.chmod(sessions, 0o700).catch(() => undefined);
  await fs.mkdir(getDSCodeArchivedSessionsDir(), { recursive: true, mode: 0o700 });
  await fs.chmod(getDSCodeArchivedSessionsDir(), 0o700).catch(() => undefined);
  await partitionExistingSessions(sessions);
  return home;
}

export interface PartitionedSessionPath {
  /** Flat hard-link retained for pi's current --resume/session-dir implementation. */
  runtimePath: string;
  /** Canonical transcript path partitioned as sessions/YYYY/MM/DD/*.jsonl. */
  storagePath: string;
}

/**
 * Link a flat pi transcript into its date partition without moving the active
 * path: Pi may append to that path at any point during partitioning.
 */
export async function partitionSessionFile(file: string): Promise<PartitionedSessionPath> {
  const sessions = getDSCodeSessionsDir();
  const runtimePath = path.resolve(file);
  const relative = path.relative(sessions, runtimePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return { runtimePath, storagePath: runtimePath };
  }
  if (path.dirname(relative) !== ".") {
    return { runtimePath: path.join(sessions, path.basename(file)), storagePath: runtimePath };
  }

  const stat = await fs.stat(runtimePath);
  const timestamp = await sessionTimestamp(runtimePath, stat.mtime);
  const date = timestamp.toISOString().slice(0, 10).split("-");
  const storagePath = path.join(sessions, ...date, path.basename(runtimePath));
  await fs.mkdir(path.dirname(storagePath), { recursive: true, mode: 0o700 });
  await fs.chmod(path.dirname(storagePath), 0o700).catch(() => undefined);

  try {
    await fs.link(runtimePath, storagePath);
  } catch (error) {
    // An earlier partitioner may have published the same link. Never replace a
    // different transcript, or copy the file when hard links aren't supported.
    const existing = isNodeError(error) && error.code === "EEXIST" ? await statOrUndefined(storagePath) : undefined;
    if (!existing || !sameFile(stat, existing)) {
      return { runtimePath, storagePath: runtimePath };
    }
  }
  await fs.chmod(runtimePath, 0o600).catch(() => undefined);
  return { runtimePath, storagePath };
}

export async function partitionExistingSessions(
  sessions = getDSCodeSessionsDir(),
): Promise<PartitionedSessionPath[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(sessions, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return [];
    throw error;
  }
  const partitioned: PartitionedSessionPath[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    partitioned.push(await partitionSessionFile(path.join(sessions, entry.name)));
  }
  return partitioned;
}

function resolveHomePath(value: string): string {
  if (value === "~") return os.homedir();
  if (value.startsWith(`~${path.sep}`)) return path.join(os.homedir(), value.slice(2));
  return path.resolve(value);
}

async function sessionTimestamp(file: string, fallback: Date): Promise<Date> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(file, "r");
    const buffer = Buffer.alloc(16 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const firstLine = buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0];
    if (!firstLine) return fallback;
    const header = JSON.parse(firstLine) as unknown;
    if (isRecord(header) && typeof header.timestamp === "string") {
      const timestamp = new Date(header.timestamp);
      if (!Number.isNaN(timestamp.getTime())) return timestamp;
    }
    return fallback;
  } catch {
    return fallback;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function statOrUndefined(file: string): Promise<import("node:fs").Stats | undefined> {
  try {
    return await fs.stat(file);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function sameFile(left: import("node:fs").Stats, right: import("node:fs").Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
