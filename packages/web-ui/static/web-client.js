function continuationWorkspace() {
  return document.querySelector('meta[name="dscode-workspace-key"]')?.content;
}

function currentLinkId() {
  return decodeURIComponent(location.pathname.split("/")[2] ?? "");
}

export function webWorkspaceKey(fallback) {
  return continuationWorkspace() ?? fallback;
}

export function webFetch(path, options = {}) {
  if (!continuationWorkspace()) return fetch(path, options);
  const headers = new Headers(options.headers);
  headers.set("X-DSCode-Web-Key", currentLinkId());
  return fetch(path, { ...options, headers, mode: "same-origin", redirect: "error" });
}

export function openWebEvents(path) {
  if (!continuationWorkspace()) return new EventSource(path);
  const separator = path.includes("?") ? "&" : "?";
  return new EventSource(`${path}${separator}linkId=${encodeURIComponent(currentLinkId())}`);
}
