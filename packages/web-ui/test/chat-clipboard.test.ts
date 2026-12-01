import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const source = readFileSync(new URL("../static/chat.js", import.meta.url), "utf8");
const section = (start: string, end: string) => source.slice(source.indexOf(start), source.indexOf(end));

function harness() {
  const state = {
    workspaceId: "workspace", connected: true, booting: false, running: false, submitting: false,
    uploading: false, uploadingFiles: [] as File[], pendingUploads: [] as { name: string; path: string }[],
  };
  const uploads: { url: string; files: File[] }[] = [];
  const notices: string[] = [];
  const handleMessagePaste = runInNewContext(`
    ${section("function randomUuid(", "state.clientId =")}
    ${section("function canUploadFiles(", "function updateComposer(")}
    ${section("const CLIPBOARD_IMAGE_EXTENSIONS", "function showFatal(")}
    handleMessagePaste
  `, {
    state, File, FormData, crypto: { getRandomValues: crypto.getRandomValues.bind(crypto) },
    renderPendingUploads() {}, updateComposer() {},
    appendSystemNotice: (message: string) => notices.push(message),
    async api(url: string, options: { body: FormData }) {
      const files = options.body.getAll("files") as File[];
      uploads.push({ url, files });
      return { ok: true, body: { files: files.map((file) => ({ name: file.name, path: `uploads/${file.name}` })) } };
    },
  });
  function paste({ files = [] as File[], itemFiles = [] as File[], text = "" } = {}) {
    let prevented = false;
    const done = handleMessagePaste({
      clipboardData: { files, items: itemFiles.map((file) => ({ kind: "file", getAsFile: () => file })), getData: () => text },
      preventDefault: () => { prevented = true; },
    });
    return { prevented, done: done as Promise<void> | undefined };
  }
  return { paste, uploads, state, notices };
}

const png = new File(["first image"], "image.png", { type: "image/png" });

it("uploads pasted files once with unique names and adds them as pending attachments", async () => {
  const { paste, uploads, state } = harness();
  const jpeg = new File(["second image"], "image.png", { type: "image/jpeg" });
  const first = paste({ files: [png, jpeg], itemFiles: [png, jpeg] });
  expect(first.prevented).toBe(true);
  await first.done;
  await paste({ itemFiles: [png] }).done;

  expect(uploads.map(({ url }) => url)).toEqual(Array(2).fill("/v1/workspaces/workspace/files"));
  const files = uploads.flatMap((batch) => batch.files);
  expect(files.map((file) => file.name.split(".").pop())).toEqual(["png", "jpg", "png"]);
  expect(new Set(files.map((file) => file.name))).toHaveProperty("size", 3);
  expect(state.pendingUploads.map((file) => file.name)).toEqual(files.map((file) => file.name));
  expect(await files[0]?.text()).toBe("first image");
});

it("leaves native text paste in place and does not upload image links or unsupported types", async () => {
  const { paste, uploads } = harness();
  const svg = new File(["<svg/>"], "image.svg", { type: "image/svg+xml" });
  expect(paste({ text: "https://example.com/image.png" }).prevented).toBe(false);
  expect(paste({ files: [svg] }).prevented).toBe(false);
  expect(uploads).toHaveLength(0);

  const mixed = paste({ text: "Look at this", files: [png] });
  expect(mixed.prevented).toBe(false);
  await mixed.done;
  expect(uploads).toHaveLength(1);
});

it("warns rather than dropping an image silently while another upload is running", async () => {
  const { paste, uploads, notices } = harness();
  const first = paste({ files: [png] });
  expect(paste({ files: [png], text: "Keep this text" }).prevented).toBe(false);
  await first.done;

  expect(uploads).toHaveLength(1);
  expect(notices).toEqual(["正在上传附件，请稍后再粘贴图片。"]);
});
