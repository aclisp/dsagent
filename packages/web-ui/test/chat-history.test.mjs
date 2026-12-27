import { expect, it, vi } from "vitest";
import { createChatHistory } from "../static/chat-history.js";

function response(before, after, fields = {}, messages = []) {
  return { ok: true, body: { messages, page: { before, after, version: after, hasEarlier: true, ...fields } } };
}

async function setup() {
  const api = vi.fn().mockResolvedValueOnce(response("a", "b"));
  const render = vi.fn(), control = vi.fn(), resync = vi.fn();
  const history = createChatHistory(api, render, control, resync);
  await history.sync("s");
  expect(api.mock.calls[0][0]).toBe("/v1/sessions/s/messages?limit=10");
  expect(render.mock.calls[0][0]).toBe("replace");
  render.mockClear();
  return { history, api, render, control, resync, paths: () => api.mock.calls.map(([path]) => path) };
}

it("does not touch the DOM on unchanged reconnects and advances on complete live turns", async () => {
  const { history, api, render, paths } = await setup();
  expect(history.matches("b")).toBe(true);
  expect(history.commit({ previous: "wrong", after: "c", version: "v" })).toBe(false);
  expect(history.commit({ previous: "b", after: "c", version: "v" })).toBe(true);
  expect(history.matches("v")).toBe(true);
  api.mockResolvedValueOnce(response("c", "c", { version: "v" }));
  await history.sync("s");
  expect(paths().at(-1)).toBe("/v1/sessions/s/messages?limit=10&after=c");
  expect(render).not.toHaveBeenCalled();
});

it("catches up across pages without moving the older edge, then re-fetches an interrupted turn", async () => {
  const { history, api, render, paths } = await setup();
  api.mockResolvedValueOnce(response("b", "c", { hasLater: true }, [1]))
    .mockResolvedValueOnce(response("c", "c", { active: true, mutableFrom: 0 }, [2]))
    .mockResolvedValueOnce(response("0", "a", { hasEarlier: false }, [0]))
    .mockResolvedValueOnce(response("c", "d", {}, [2, 3]));
  await history.sync("s");
  await history.earlier();
  await history.earlier();
  expect(history.commit({ previous: "c", after: "d", version: "d" })).toBe(false);
  await history.sync("s");
  expect(paths().slice(1).map(path => path.split("&")[1])).toEqual(["after=b", "after=c", "before=a", "after=c"]);
  expect(render.mock.calls.map(([mode]) => mode)).toEqual(["append", "append", "prepend", "append"]);
});

it("retries older pages only on demand and resyncs instead of prepending an invalidated page", async () => {
  const { history, api, control, render, resync, paths } = await setup();
  history.trim("trimmed");
  api.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce(response("x", "y", { reset: true }));
  await history.earlier();
  await history.earlier();
  expect(control).toHaveBeenLastCalledWith("retry");
  expect(paths()).toHaveLength(2);
  expect(paths().at(-1)).toContain("before=trimmed");
  await history.earlier(true);
  expect(resync).toHaveBeenCalledOnce();
  expect(render).not.toHaveBeenCalled();
});

it("ignores late backfill after a reset or a session switch", async () => {
  const { history, api, render, paths } = await setup();
  const late = Promise.withResolvers();
  api.mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(response("x", "y", { reset: true }))
    .mockResolvedValueOnce(response("p", "q"));
  const loading = history.earlier();
  await history.earlier();
  await history.sync("s");
  await history.sync("other");
  late.resolve(response("0", "a"));
  await loading;
  expect(paths().at(-1)).toBe("/v1/sessions/other/messages?limit=10");
  expect(render.mock.calls.map(([mode]) => mode)).toEqual(["replace", "replace"]);
  expect(history.matches("q")).toBe(true);
});
