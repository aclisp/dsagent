// The DOM owns the actual transcript. Keep only the two edges and the
// snapshot version here, so scrolling back doesn't duplicate tool output.
export function createChatHistory(api, render, showEarlier, resync) {
  let sessionId = null;
  let before = null;
  let after = null;
  let version = null;
  let interrupted = false;
  let pending = null;
  let failed = false;

  function edge(cursor) {
    before = cursor;
    failed = false;
    showEarlier(before ? "ready" : "hidden");
  }

  async function fetchPage(id, direction, cursor, signal) {
    const query = new URLSearchParams({ limit: "10" });
    if (cursor) query.set(direction, cursor);
    const response = await api(`/v1/sessions/${id}/messages?${query}`, { signal });
    return response.ok && response.body?.page ? response.body : null;
  }

  async function sync(id, options) {
    pending?.abort();
    const request = pending = new AbortController();
    try {
      let cursor = sessionId === id ? after : null;
      for (;;) {
        const result = await fetchPage(id, "after", cursor, request.signal);
        if (!result || request.signal.aborted) return false;
        const { messages, page } = result;
        const replace = !cursor || page.reset;
        if (replace) edge(page.hasEarlier ? page.before : null);
        if (replace || messages.length || interrupted || version !== page.version) {
          render(replace ? "replace" : "append", result, options);
        }
        sessionId = id;
        after = page.after;
        version = page.version;
        interrupted = page.active;
        if (!page.hasLater) return true;
        if (cursor === after) return false;
        cursor = after;
      }
    } finally {
      if (pending === request) {
        pending = null;
        edge(before);
      }
    }
  }

  async function earlier(retry = false) {
    if (!before || pending || (failed && !retry)) return;
    const cursor = before;
    const request = pending = new AbortController();
    showEarlier("loading");
    try {
      const result = await fetchPage(sessionId, "before", cursor, request.signal);
      if (request.signal.aborted || before !== cursor) return;
      if (!result) {
        failed = true;
        showEarlier("retry");
      } else if (result.page.reset) {
        // The stream may have advanced while this request was in flight.
        resync();
      } else {
        render("prepend", result);
        edge(result.page.hasEarlier ? result.page.before : null);
      }
    } finally {
      if (pending === request) pending = null;
    }
  }

  function commit(history) {
    // Only a turn observed from the beginning can be committed from SSE.
    // A resumed stream may be missing text deltas or entire tool results.
    if (interrupted || !history || history.previous !== after) return false;
    after = history.after;
    version = history.version;
    return true;
  }

  return { sync, earlier, trim: edge, commit, matches: current => version === current };
}
