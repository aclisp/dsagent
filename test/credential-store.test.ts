import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDSCodeCredentialStore,
  type DSCodeKeyringFactory,
} from "../packages/core/src/credential-store.ts";

class MemoryKeyring implements DSCodeKeyringFactory {
  readonly values = new Map<string, string>();

  create(service: string, account: string) {
    const key = `${service}:${account}`;
    return {
      getPassword: () => this.values.get(key) ?? null,
      setPassword: (password: string) => {
        this.values.set(key, password);
      },
      deletePassword: () => this.values.delete(key),
    };
  }
}

describe("DSCode credential storage", () => {
  const temporaryDirectories: string[] = [];
  const originalHome = process.env.DSCODE_HOME;

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.DSCODE_HOME;
    else process.env.DSCODE_HOME = originalHome;
    await Promise.all(
      temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true })),
    );
  });

  it("keeps file credentials in place, even when the keyring contains the same provider", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-credential-test-"));
    temporaryDirectories.push(root);
    process.env.DSCODE_HOME = root;
    const authPath = path.join(root, "auth.json");
    const metadataPath = path.join(root, "credential-metadata.json");
    await fs.writeFile(
      authPath,
      JSON.stringify({
        deepseek: { type: "api_key", key: "sk-secret" },
        "openai-codex": {
          type: "oauth",
          access: "access-token",
          refresh: "refresh-token",
          expires: 123,
        },
      }),
      { mode: 0o600 },
    );
    const keyring = new MemoryKeyring();
    const shared = await createDSCodeCredentialStore({ mode: "keyring", metadataPath, keyringFactory: keyring });
    await shared.modify("deepseek", async () => ({ type: "api_key", key: "shared" }));
    const original = await fs.readFile(authPath, "utf8");

    const store = await createDSCodeCredentialStore({
      mode: "auto",
      authPath,
      metadataPath,
      keyringFactory: keyring,
    });

    await expect(store.read("deepseek")).resolves.toEqual({ type: "api_key", key: "sk-secret" });
    await expect(store.list()).resolves.toEqual(
      expect.arrayContaining([
        { providerId: "deepseek", type: "api_key", source: "file", alsoInKeyring: true },
        { providerId: "openai-codex", type: "oauth", source: "file" },
      ]),
    );
    expect(await fs.readFile(authPath, "utf8")).toBe(original);
    await store.modify("deepseek", async () => ({ type: "api_key", key: "updated" }));
    expect(JSON.parse(await fs.readFile(authPath, "utf8")).deepseek.key).toBe("updated");
    expect(await shared.read("deepseek")).toMatchObject({ key: "shared" });

    await expect(store.remove("deepseek")).resolves.toEqual({ source: "file", alsoInKeyring: true });
    await expect(store.read("deepseek")).resolves.toMatchObject({ key: "shared" });
    expect(JSON.parse(await fs.readFile(authPath, "utf8"))).not.toHaveProperty("deepseek");
    await store.delete("deepseek");
    await expect(shared.read("deepseek")).resolves.toBeUndefined();
  });

  it.each(["file", "keyring"] as const)("refreshes an existing %s OAuth token in place under lock", async (source) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-credential-test-"));
    temporaryDirectories.push(root);
    process.env.DSCODE_HOME = root;
    const keyringFactory = new MemoryKeyring();
    const origin = await createDSCodeCredentialStore({ mode: source, keyringFactory });
    const auto = await createDSCodeCredentialStore({ mode: "auto", keyringFactory });
    await origin.modify("oauth", async () => ({ type: "oauth", access: "a", refresh: "r", expires: 1 }));
    const refresh = () => auto.modify("oauth", async current => {
      if (current?.type !== "oauth") throw new Error("Missing token");
      return { ...current, refresh: current.refresh + "!" };
    });
    await Promise.all([refresh(), refresh()]);
    expect(await origin.read("oauth")).toMatchObject({ refresh: "r!!" });
    const other = await createDSCodeCredentialStore({ mode: source === "file" ? "keyring" : "file", keyringFactory });
    expect(await other.read("oauth")).toBeUndefined();
  });

  it("uses keyring for a new login and never retries a failed keyring operation in the file", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-credential-test-"));
    temporaryDirectories.push(root);
    process.env.DSCODE_HOME = root;
    const keyringFactory = new MemoryKeyring();
    const auto = await createDSCodeCredentialStore({ mode: "auto", keyringFactory });
    const login = vi.fn(async () => ({ type: "api_key" as const, key: "new" }));
    await auto.modify("deepseek", login);
    expect(await auto.list()).toEqual([{ providerId: "deepseek", type: "api_key", source: "keyring" }]);
    const entry = keyringFactory.create("ai.aclisp.dscode", "deepseek");
    vi.spyOn(keyringFactory, "create").mockReturnValue(entry);
    vi.spyOn(entry, "setPassword").mockImplementation(() => { throw new Error("write denied"); });
    await expect(auto.modify("deepseek", login)).rejects.toThrow("write denied");
    vi.spyOn(entry, "getPassword").mockImplementation(() => { throw new Error("locked"); });
    await expect(auto.read("deepseek")).rejects.toThrow("locked");
    await expect(auto.modify("deepseek", login)).rejects.toThrow("locked");
    expect(login).toHaveBeenCalledTimes(2);
    await expect(fs.stat(path.join(root, "auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("serializes OAuth refreshes through the same keyring credential store", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "dscode-credential-test-"));
    temporaryDirectories.push(root);
    process.env.DSCODE_HOME = root;
    const keyring = new MemoryKeyring();
    const store = await createDSCodeCredentialStore({
      mode: "keyring",
      metadataPath: path.join(root, "metadata.json"),
      keyringFactory: keyring,
    });
    await store.modify("openai-codex", async () => ({
      type: "oauth",
      access: "old",
      refresh: "refresh",
      expires: 1,
    }));
    await store.modify("openai-codex", async (current) => ({
      ...(current?.type === "oauth" ? current : { refresh: "refresh" }),
      type: "oauth",
      access: "new",
      expires: 2,
    }));

    await expect(store.read("openai-codex")).resolves.toMatchObject({ access: "new", expires: 2 });
    await store.delete("openai-codex");
    await expect(store.read("openai-codex")).resolves.toBeUndefined();
  });
});
