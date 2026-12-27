import { marked } from "/marked.esm.js";
import { createChatHistory } from "/chat-history.js";
import { openWebEvents, webFetch, webWorkspaceKey } from "/web-client.js";

marked.setOptions({ gfm: true });

const configuredAgentName = document.querySelector('meta[name="chat-agent-name"]')?.content;
if (!configuredAgentName) throw new Error("Chat agent name is not configured");
const agentName = configuredAgentName;
const appElement = document.getElementById("chat-app");
const fatalScreen = document.getElementById("fatal-screen");
const statusElement = document.getElementById("agent-status");
const statusText = document.getElementById("agent-status-text");
const connectionBanner = document.getElementById("connection-banner");
const scroller = document.getElementById("message-scroller");
const messagesElement = document.getElementById("messages");
const earlierButton = document.getElementById("earlier-messages");
const stableEnd = document.createComment("synced history");
const chatHistory = createChatHistory(api, renderHistoryPage, showEarlier, resyncHistory);
const jumpLatestButton = document.getElementById("jump-latest");
const scrollEarliestHotspot = document.getElementById("scroll-earliest");
const composerElement = document.querySelector(".composer");
const composerActivity = document.getElementById("composer-activity");
const composerActivityLabel = document.getElementById("composer-activity-label");
const composerForm = document.getElementById("composer-form");
const messageInput = document.getElementById("message-input");
const uploadButton = document.getElementById("upload-button");
const fileInput = document.getElementById("file-input");
const actionButton = document.getElementById("action-button");
const pendingAttachmentsElement = document.getElementById("pending-attachments");
const modalBackdrop = document.getElementById("modal-backdrop");
const modalTitle = document.getElementById("modal-title");
const modalMessage = document.getElementById("modal-message");
const modalControl = document.getElementById("modal-control");
const modalObserver = document.getElementById("modal-observer");
const modalActions = document.getElementById("modal-actions");

const STALE_MS = 90_000;
const WATCHDOG_MS = 15_000;
const RECONNECT_GAP_MS = 10_000;
const NEAR_BOTTOM_PX = 90;
const BOTTOM_EPSILON_PX = 2;
const JUMP_LATEST_DISTANCE_PX = 960;
const MAX_INPUT_HEIGHT = 88;
const HEADER_GESTURE_THRESHOLD_PX = 14;
const TIME_SEPARATOR_INTERVAL_MS = 5 * 60_000;
const RETAINED_TURN_TARGET = 100;
const TURN_TRIM_BUFFER = 20;
const RETAINED_TIMELINE_ITEM_TARGET = 500;
const TIMELINE_ITEM_TRIM_BUFFER = 100;
const WORKING_PHASE_LABELS = {
  processing: "正在处理",
  reading: "理解问题",
  thinking: "正在思考",
  output: "正在输出",
  executing: "正在执行",
  compaction: "整理记忆",
};
const UPLOAD_PREFIX = /^\[Uploaded files: (.*)\]\n?([\s\S]*)$/;
const SCHEDULED_TASK_PREFIX = /^\[Scheduled task: [a-z0-9]+(?:-[a-z0-9]+)*(?:; source=[a-z0-9][a-z0-9-]*)?\]\n\n([\s\S]*)$/;
const IM_MESSAGE_PREFIX = /^\[IM message: (group|direct)=[a-z0-9][a-z0-9-]*; sender=[a-z0-9][a-z0-9-]*\]\r?\n\r?\n([\s\S]*)$/;
const timeFormatter = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

const state = {
  workspaceId: null,
  sessionId: null,
  sessionChange: null,
  stream: null,
  clientId: null,
  currentTurnId: null,
  currentTurnClientId: null,
  lastTerminalTurnId: null,
  observedSubmissionTurnId: null,
  running: false,
  aborting: false,
  submitting: false,
  connected: false,
  booting: true,
  uploading: false,
  workingPhase: "processing",
  workingSeconds: null,
  liveTurn: null,
  pendingUploads: [],
  uploadingFiles: [],
  composing: false,
  followLatest: true,
  jumpingToLatest: false,
  scrollingToEarliest: false,
  scrollIntent: null,
  lastTimeSeparatorTimestamp: null,
  lastRenderedUserTurnId: null,
  lastAssistantText: "",
  historyLastTurn: null,
  historyTurnPendingBinding: false,
  currentRequestKey: null,
  respondingRequestKey: null,
  reconnecting: false,
  reconnectDue: false,
  historySyncDue: false,
  lastReconnectAt: 0,
  lastEventAt: 0,
  watchdog: null,
  timelineRetentionReady: false,
  timelineTargetTurns: RETAINED_TURN_TARGET,
  timelineMaxTurns: RETAINED_TURN_TARGET + TURN_TRIM_BUFFER,
  timelineTargetItems: RETAINED_TIMELINE_ITEM_TARGET,
  timelineMaxItems: RETAINED_TIMELINE_ITEM_TARGET + TIMELINE_ITEM_TRIM_BUFFER,
  historyBuffer: null,
  trimmingTimeline: false,
};

function randomUuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

state.clientId = sessionStorage.getItem("chatClientId");
if (!state.clientId) {
  state.clientId = randomUuid();
  sessionStorage.setItem("chatClientId", state.clientId);
}

let followLatestFrame = null;
let observedWorkSummary = null;
let workSummaryVisible = true;
const workSummaryObserver = new IntersectionObserver(handleWorkSummaryVisibility, { root: scroller });
let pointerScrollTop = null;
let lastScrollTop = scroller.scrollTop;
let previousTouchY = null;
let headerGestureDistance = 0;
const compactHeaderMedia = window.matchMedia(
  "(orientation: landscape) and (max-height: 500px) and (pointer: coarse)",
);

async function api(path, options = {}) {
  try {
    const response = await webFetch(path, options);
    const text = await response.text();
    let body = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { ok: response.ok, status: response.status, body };
  } catch (error) {
    return { ok: false, status: 0, body: { error: String(error) } };
  }
}

function jsonPost(path, body) {
  return api(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function isNearBottom() {
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < NEAR_BOTTOM_PX;
}

function isAtBottom() {
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= BOTTOM_EPSILON_PX;
}

function updateJumpLatestButton() {
  const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  jumpLatestButton.hidden = state.followLatest || distanceFromBottom < JUMP_LATEST_DISTANCE_PX;
}

function scheduleFollowLatest() {
  if (
    !state.followLatest
    || followLatestFrame !== null
    || previousTouchY !== null
    || isAtBottom()
  ) return;
  followLatestFrame = requestAnimationFrame(() => {
    followLatestFrame = null;
    // Leave active dragging and native bottom overscroll to the browser.
    if (!state.followLatest || previousTouchY !== null || isAtBottom()) return;
    scroller.scrollTop = scroller.scrollHeight;
    updateJumpLatestButton();
  });
}

function afterContentChange(force = false) {
  if (state.historyBuffer) return;
  if (force) {
    state.followLatest = true;
    state.jumpingToLatest = false;
    state.scrollingToEarliest = false;
    state.scrollIntent = null;
  }
  trimTimelineIfNeeded();
  if (state.followLatest) scheduleFollowLatest();
  updateJumpLatestButton();
}

function stopFollowingLatest() {
  if (scroller.scrollHeight <= scroller.clientHeight) return;
  state.followLatest = false;
  state.jumpingToLatest = false;
  if (followLatestFrame !== null) cancelAnimationFrame(followLatestFrame);
  followLatestFrame = null;
  updateJumpLatestButton();
}

function recordScrollIntent(intent) {
  state.scrollIntent = intent;
  state.scrollingToEarliest = false;
  if (intent === "older") {
    stopFollowingLatest();
  } else if (isAtBottom()) {
    // Resuming follow intent does not require another scroll to the same place.
    state.followLatest = true;
    state.jumpingToLatest = false;
    state.scrollIntent = null;
    updateJumpLatestButton();
  }
}

function isBackForwardNavigation() {
  return performance.getEntriesByType("navigation")[0]?.type === "back_forward";
}

function positionJumpButton() {
  jumpLatestButton.style.bottom = `${composerElement.offsetHeight + 14}px`;
}

function setHeaderCollapsed(collapsed) {
  appElement.classList.toggle(
    "is-header-collapsed",
    collapsed && compactHeaderMedia.matches,
  );
}

function updateHeaderFromTouch(delta) {
  if (!compactHeaderMedia.matches || delta === 0) return;
  if (Math.sign(delta) !== Math.sign(headerGestureDistance)) headerGestureDistance = 0;
  headerGestureDistance += delta;
  if (
    headerGestureDistance >= HEADER_GESTURE_THRESHOLD_PX
    && scroller.scrollHeight > scroller.clientHeight
    && scroller.scrollTop > 0
  ) {
    setHeaderCollapsed(true);
    headerGestureDistance = 0;
  } else if (headerGestureDistance <= -HEADER_GESTURE_THRESHOLD_PX) {
    setHeaderCollapsed(false);
    headerGestureDistance = 0;
  }
}

function scrollToEarliest() {
  setHeaderCollapsed(false);
  if (scroller.scrollHeight <= scroller.clientHeight) return;
  recordScrollIntent("older");
  if (scroller.scrollTop <= 1) {
    state.scrollingToEarliest = false;
    return;
  }
  state.scrollingToEarliest = true;
  scroller.scrollTo({ top: 0, behavior: "smooth" });
}

function resetTimeline() {
  messagesElement.replaceChildren();
  state.lastTimeSeparatorTimestamp = null;
  state.lastRenderedUserTurnId = null;
  state.lastAssistantText = "";
  state.historyLastTurn = null;
  state.historyTurnPendingBinding = false;
  state.timelineRetentionReady = false;
  state.timelineTargetTurns = RETAINED_TURN_TARGET;
  state.timelineMaxTurns = RETAINED_TURN_TARGET + TURN_TRIM_BUFFER;
  state.timelineTargetItems = RETAINED_TIMELINE_ITEM_TARGET;
  state.timelineMaxItems = RETAINED_TIMELINE_ITEM_TARGET + TIMELINE_ITEM_TRIM_BUFFER;
}

function localDateKey(timestamp) {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function timeSeparatorLabel(timestamp) {
  const date = new Date(timestamp);
  const today = new Date();
  if (localDateKey(timestamp) === localDateKey(today.getTime())) return timeLabel(timestamp);
  const datePart = date.getFullYear() === today.getFullYear()
    ? `${date.getMonth() + 1} 月 ${date.getDate()} 日`
    : `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  return `${datePart} ${timeLabel(timestamp)}`;
}

function timeLabel(timestamp) {
  return timeFormatter.format(new Date(timestamp));
}

function createTimeSeparator(timestamp) {
  const separator = document.createElement("div");
  separator.className = "time-separator";
  separator.dataset.timestamp = String(timestamp);
  separator.textContent = timeSeparatorLabel(timestamp);
  return separator;
}

function ensureTimeSeparator(timestamp) {
  const previousTimestamp = state.lastTimeSeparatorTimestamp;
  const changedDate = previousTimestamp === null
    || localDateKey(timestamp) !== localDateKey(previousTimestamp);
  const separatedByTime = previousTimestamp === null
    || timestamp - previousTimestamp >= TIME_SEPARATOR_INTERVAL_MS;
  if (changedDate || separatedByTime) {
    (state.historyBuffer ?? messagesElement).appendChild(createTimeSeparator(timestamp));
    state.lastTimeSeparatorTimestamp = timestamp;
  }
}

function timelineUserRows(children = [...messagesElement.children]) {
  return children.filter(
    (element) => element.dataset.role === "user",
  );
}

function configureTimelineRetention() {
  const turnCount = timelineUserRows().length;
  const itemCount = messagesElement.childElementCount;
  state.timelineTargetTurns = Math.max(RETAINED_TURN_TARGET, turnCount);
  state.timelineMaxTurns = state.timelineTargetTurns + TURN_TRIM_BUFFER;
  state.timelineTargetItems = Math.max(RETAINED_TIMELINE_ITEM_TARGET, itemCount);
  state.timelineMaxItems = state.timelineTargetItems + TIMELINE_ITEM_TRIM_BUFFER;
  state.timelineRetentionReady = true;
}

function trimTimelineIfNeeded() {
  if (!state.timelineRetentionReady || state.trimmingTimeline) return false;

  const children = [...messagesElement.children];
  const users = timelineUserRows(children);
  if (
    users.length <= state.timelineMaxTurns
    && children.length <= state.timelineMaxItems
  ) return false;

  let boundaryPosition = Math.max(0, users.length - state.timelineTargetTurns);
  const minimumItemIndex = Math.max(0, children.length - state.timelineTargetItems);
  while (
    boundaryPosition < users.length - 1
    && children.indexOf(users[boundaryPosition]) < minimumItemIndex
  ) boundaryPosition += 1;
  if (boundaryPosition <= 0) return false;

  const boundary = users[boundaryPosition];
  if (!boundary.dataset.cursor) return false;
  const boundaryIndex = children.indexOf(boundary);
  const removable = children.slice(0, boundaryIndex);
  const removedTurns = timelineUserRows(removable).length;
  if (removedTurns === 0 || pointerScrollTop !== null || previousTouchY !== null) return false;

  if (!state.followLatest) {
    const lastRemovable = removable.at(-1);
    if (
      lastRemovable
      && lastRemovable.getBoundingClientRect().bottom
        > scroller.getBoundingClientRect().top + 1
    ) return false;
  }

  state.trimmingTimeline = true;
  try {
    const anchorTop = boundary.getBoundingClientRect().top;
    for (const element of removable) element.remove();
    chatHistory.trim(boundary.dataset.cursor);

    const timestamp = Number(boundary.dataset.timestamp);
    const separator = createTimeSeparator(Number.isFinite(timestamp) ? timestamp : Date.now());
    messagesElement.insertBefore(separator, boundary);
    const latestSeparator = [...messagesElement.querySelectorAll(".time-separator")].at(-1);
    const latestTimestamp = Number(latestSeparator?.dataset.timestamp);
    state.lastTimeSeparatorTimestamp = Number.isFinite(latestTimestamp)
      ? latestTimestamp
      : null;

    const anchorOffset = boundary.getBoundingClientRect().top - anchorTop;
    if (anchorOffset !== 0) scroller.scrollTop += anchorOffset;
    return true;
  } finally {
    state.trimmingTimeline = false;
  }
}

function isFilePathToken(text) {
  if (/\s/.test(text)) return false;
  if (/[#?@<>=&|:]/.test(text)) return false;
  return text.includes("/") || /^[^\s.].*\.[A-Za-z]{1,10}$/.test(text);
}

function shareHref(rawPath) {
  const relative = rawPath
    .replace(/^\/workspace\//, "")
    .replace(/[.,;:!?)]+$/, "");
  return `/share/${state.workspaceId}/${relative
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")}`;
}

function setArtifactLink(link, path) {
  if (typeof path !== "string" || !/^\/s\/[A-Za-z0-9_-]{12}\/$/.test(path)) return false;
  link.href = new URL(path, window.location.origin).href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  if (!link.textContent || link.textContent === path) link.textContent = link.href;
  return true;
}

function enhanceFileLinks(root) {
  for (const link of root.querySelectorAll("a[href]")) {
    const href = link.getAttribute("href");
    if (setArtifactLink(link, href)) continue;
    const suffixIndex = href.search(/[?#]/);
    const path = suffixIndex < 0 ? href : href.slice(0, suffixIndex);
    const suffix = suffixIndex < 0 ? "" : href.slice(suffixIndex);
    if (path.startsWith("/workspace/") || (!path.startsWith("/") && isFilePathToken(path))) {
      try {
        link.href = shareHref(decodeURIComponent(path)) + suffix;
      } catch {
        // Leave malformed percent-encoded links unchanged.
      }
    }
  }

  for (const code of root.querySelectorAll("code")) {
    if (code.closest("pre") || code.closest("a")) continue;
    const value = code.textContent ?? "";
    if (!isFilePathToken(value)) continue;
    const link = document.createElement("a");
    link.href = shareHref(value);
    code.replaceWith(link);
    link.appendChild(code);
  }

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const textNodes = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.parentElement?.closest("a, code, pre")) textNodes.push(node);
  }
  const pattern = /\/workspace\/([^\s<]+)/g;
  for (const node of textNodes) {
    const text = node.textContent ?? "";
    if (!pattern.test(text)) continue;
    pattern.lastIndex = 0;
    const fragment = document.createDocumentFragment();
    let lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      fragment.append(text.slice(lastIndex, match.index));
      const raw = match[0];
      const clean = raw.replace(/[.,;:!?)]+$/, "");
      const trailing = raw.slice(clean.length);
      const link = document.createElement("a");
      link.href = shareHref(clean);
      link.textContent = clean;
      fragment.append(link, trailing);
      lastIndex = match.index + raw.length;
    }
    fragment.append(text.slice(lastIndex));
    node.replaceWith(fragment);
  }
}

function renderAssistantMarkdown(element, text) {
  element.innerHTML = marked.parse(text);
  enhanceFileLinks(element);
}

function parseUploadedMessage(raw) {
  const match = UPLOAD_PREFIX.exec(raw);
  if (!match) return { text: raw, attachments: [] };
  const attachments = match[1]
    .split(", ")
    .map((path) => path.trim())
    .filter(Boolean)
    .map((path) => ({ name: path.split("/").pop() || path, path }));
  return { text: match[2], attachments };
}

function parseScheduledTaskMessage(raw) {
  const match = SCHEDULED_TASK_PREFIX.exec(raw);
  return match ? match[1].trim() : null;
}

function parseImMessagePrompt(raw) {
  const match = IM_MESSAGE_PREFIX.exec(raw);
  if (!match) return null;
  return { text: match[2], type: match[1] };
}

function appendMessageSource(meta, type) {
  const source = document.createElement("span");
  source.className = "message-source";
  source.textContent = type === "direct" ? "单聊" : "群聊";
  meta.appendChild(source);
}

function appendScheduledTaskEvent(prompt, timestamp = Date.now()) {
  ensureTimeSeparator(timestamp);
  const event = document.createElement("details");
  event.className = "scheduled-task-event";
  event.dataset.role = "user";
  event.dataset.timestamp = String(timestamp);
  const summary = document.createElement("summary");
  const title = document.createElement("strong");
  title.textContent = "定时任务";
  const promptText = document.createElement("span");
  promptText.className = "scheduled-task-prompt";
  promptText.textContent = prompt;
  summary.append(title, promptText);
  event.append(summary);
  (state.historyBuffer ?? messagesElement).appendChild(event);
  afterContentChange();
  return event;
}

function appendUserTimelineMessage(raw, timestamp = Date.now()) {
  const scheduledPrompt = parseScheduledTaskMessage(raw);
  if (scheduledPrompt !== null) {
    return appendScheduledTaskEvent(scheduledPrompt, timestamp);
  }
  const imMessage = parseImMessagePrompt(raw);
  const message = appendMessage(
    "user",
    imMessage?.text ?? raw,
    timestamp,
  );
  if (imMessage !== null) {
    appendMessageSource(message.meta, imMessage.type);
    afterContentChange();
  }
  return message.row;
}

function createAttachmentList(attachments) {
  if (attachments.length === 0) return null;
  const list = document.createElement("div");
  list.className = "attachment-list";
  for (const attachment of attachments) {
    const link = document.createElement("a");
    link.className = "attachment-card";
    link.href = shareHref(attachment.path);
    const icon = document.createElement("span");
    icon.className = "attachment-icon";
    icon.textContent = "📎";
    const name = document.createElement("span");
    name.className = "attachment-name";
    name.textContent = attachment.name;
    link.append(icon, name);
    list.appendChild(link);
  }
  return list;
}

function createMessageRow(role, timestamp) {
  ensureTimeSeparator(timestamp);
  const row = document.createElement("article");
  row.className = `message-row is-${role}`;
  row.dataset.role = role;
  row.dataset.timestamp = String(timestamp);
  if (role === "assistant") {
    const avatar = document.createElement("img");
    avatar.className = "message-avatar";
    avatar.src = "/favicon.png";
    avatar.alt = agentName;
    row.appendChild(avatar);
  }
  const column = document.createElement("div");
  column.className = "message-column";
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  const meta = document.createElement("div");
  meta.className = "message-meta";
  column.append(bubble, meta);
  row.appendChild(column);
  (state.historyBuffer ?? messagesElement).appendChild(row);
  return { row, bubble, meta };
}

function appendMessage(role, rawText, timestamp = Date.now(), options = {}) {
  const parts = role === "user"
    ? parseUploadedMessage(rawText)
    : { text: rawText, attachments: options.attachments ?? [] };
  const elements = createMessageRow(role, timestamp);
  if (role === "assistant") {
    renderAssistantMarkdown(elements.bubble, parts.text);
    state.lastAssistantText = parts.text;
  } else {
    const text = document.createElement("div");
    text.className = "plain-text";
    text.textContent = parts.text;
    if (parts.text.length > 0) elements.bubble.appendChild(text);
  }
  const attachmentList = createAttachmentList(parts.attachments);
  if (attachmentList) elements.bubble.appendChild(attachmentList);
  afterContentChange(options.forceScroll);
  return { ...elements, text: parts.text, rawText };
}

function appendSystemNotice(text, kind = "info", timestamp = Date.now(), options = {}) {
  if (options.showTimeSeparator !== false) ensureTimeSeparator(timestamp);
  const notice = document.createElement("div");
  notice.className = `system-notice${kind === "info" ? "" : ` is-${kind}`}`;
  notice.textContent = text;
  (state.historyBuffer ?? messagesElement).appendChild(notice);
  afterContentChange();
  return notice;
}

function appendArtifactResult(artifact, timestamp = Date.now()) {
  if (!artifact) return;
  if (artifact.kind === "preview" && Array.isArray(artifact.files)) {
    const { bubble } = createMessageRow("assistant", timestamp);
    const heading = document.createElement("p");
    heading.textContent = `待发布 · ${artifact.directory} · 入口 ${artifact.entry}`;
    const details = document.createElement("details");
    details.open = true;
    const summary = document.createElement("summary");
    summary.textContent = `文件清单（${artifact.files.length} 个）`;
    const files = document.createElement("pre");
    files.textContent = artifact.files.join("\n");
    const confirmation = document.createElement("p");
    confirmation.textContent = "核对文件清单后，可以回复确认。";
    details.append(summary, files);
    bubble.append(heading, details, confirmation);
  } else if (artifact.kind === "published" || artifact.kind === "list") {
    const publications = artifact.kind === "published" ? [artifact.publication] : artifact.publications;
    if (!Array.isArray(publications)) return;
    const { bubble } = createMessageRow("assistant", timestamp);
    const heading = document.createElement("p");
    heading.textContent = artifact.kind === "published" ? "分享链接" : "当前工作区的有效分享链接";
    bubble.appendChild(heading);
    if (!publications.length) {
      const empty = document.createElement("p");
      empty.textContent = "暂无分享链接。";
      bubble.appendChild(empty);
    } else {
      const list = document.createElement("ul");
      for (const publication of publications) {
        const link = document.createElement("a");
        if (!setArtifactLink(link, publication?.sharePath)) continue;
        const item = document.createElement("li");
        item.append(`${publication.entry} · ${new Date(publication.publishedAt).toLocaleString()}`, document.createElement("br"), link);
        list.appendChild(item);
      }
      bubble.appendChild(list);
    }
  }
  afterContentChange();
}

function appendCheckpointDiff(event) {
  const container = document.createElement("details");
  container.className = "checkpoint-diff";
  container.open = true;
  const summary = document.createElement("summary");
  summary.textContent = `diff ${event.checkpointId}`;
  const patch = document.createElement("pre");
  patch.textContent = typeof event.patch === "string" ? event.patch : "";
  container.append(summary, patch);
  ensureTimeSeparator(Date.now());
  messagesElement.appendChild(container);
  afterContentChange();
}

function discardLiveTurn() {
  const renderFrame = state.liveTurn?.assistantBubble?.renderFrame;
  if (renderFrame !== undefined) cancelAnimationFrame(renderFrame);
  state.liveTurn?.process?.details.remove();
  state.liveTurn = null;
  updateComposerActivity();
}

function streamAssistantDelta(event) {
  if (
    typeof event.delta !== "string"
    || typeof event.turnId !== "string"
    || event.turnId !== state.currentTurnId
  ) return;
  const turn = ensureLiveTurn(event.turnId);
  if (!turn) return;
  let message = turn.assistantBubble;
  if (!message) {
    message = turn.assistantBubble = appendMessage("assistant", "", Date.now());
  }
  message.text += event.delta;
  state.lastAssistantText = message.text;
  if (message.renderFrame === undefined) {
    message.renderFrame = requestAnimationFrame(() => {
      message.renderFrame = undefined;
      renderAssistantMarkdown(message.bubble, message.text);
      afterContentChange();
    });
  }
}

function toolLabel(name) {
  const labels = {
    read: "读取文件",
    grep: "搜索内容",
    find: "查找文件",
    ls: "查看文件夹",
    apply_patch: "修改文件",
    edit: "修改文件",
    write: "保存文件",
    exec_command: "执行命令",
    write_stdin: "查看进度",
    bash: "执行命令",
    powershell: "执行命令",
    codemode: "运行脚本",
    tool_search: "查找工具",
    web_search: "搜索网页",
    web_image_search: "搜索图片",
    web_fetch: "读取网页",
    list_mcp_resources: "浏览资源",
    list_mcp_resource_templates: "浏览模板",
    read_mcp_resource: "读取资源",
  };
  if (Object.hasOwn(labels, name)) return labels[name];
  if (name.startsWith("mcp__")) return "使用工具";
  return "执行操作";
}

function ensureWorkProcess(turn, timestamp = Date.now()) {
  if (turn.process) return turn.process;
  const details = document.createElement("details");
  details.className = "work-process";
  const summary = document.createElement("summary");
  const summaryText = document.createElement("span");
  summaryText.setAttribute("aria-live", "polite");
  const summaryMeta = document.createElement("span");
  summaryMeta.className = "work-summary-meta";
  summaryMeta.setAttribute("aria-live", "off");
  summary.append(summaryText, summaryMeta);
  const empty = document.createElement("p");
  empty.className = "work-empty";
  empty.textContent = "本轮暂未记录到工具操作。";
  const stepsElement = document.createElement("ol");
  stepsElement.className = "work-steps";
  details.append(summary, empty, stepsElement);
  const timeline = state.historyBuffer ?? messagesElement;
  if (turn.userRow?.parentNode === timeline) {
    turn.userRow.after(details);
  } else {
    ensureTimeSeparator(timestamp);
    timeline.appendChild(details);
  }
  turn.process = {
    details,
    summary,
    summaryText,
    summaryMeta,
    empty,
    stepsElement,
    steps: new Map(),
    activeSteps: new Set(),
    status: state.liveTurn === turn ? "running" : "unknown",
  };
  updateWorkProcess(turn);
  afterContentChange();
  return turn.process;
}

function toolResultText(result) {
  if (typeof result === "string") return result;
  if (Array.isArray(result)) return result.map(toolResultText).filter(Boolean).join("\n");
  if (!result || typeof result !== "object") return "";
  if (typeof result.text === "string") return result.text;
  return "content" in result ? toolResultText(result.content) : "";
}

function isAuthorizationDenied(result, toolName) {
  const text = toolResultText(result).trim();
  if (text === "Denied by user") return true;
  if (toolName === "apply_patch") return /^Denied [^\r\n]+ by user$/.test(text);
  if (toolName === "exec_command") {
    return text === "Destructive command denied by user"
      || /^User denied (?:network access|unrestricted host filesystem and network access) for: [^\r\n]+$/.test(text);
  }
  return false;
}

function toolResultOutcome(result, isError, toolName) {
  if (isError !== true) return "completed";
  return isAuthorizationDenied(result, toolName) ? "denied" : "failed";
}

function currentWorkLabel(turn) {
  if (!state.connected) return "正在重新连接";
  if (turn.pendingSubmission) return "正在发送";
  if (state.aborting) return "正在停止";
  if (state.currentRequestKey !== null) {
    return state.currentTurnClientId === state.clientId ? "等待你的操作" : "等待另一页面操作";
  }
  if (state.workingPhase === "executing") {
    const active = [...turn.process.activeSteps].at(-1);
    if (active) return `正在${active.label}`;
  }
  return WORKING_PHASE_LABELS[state.workingPhase] ?? "正在处理";
}

function formatWorkDuration(durationMs) {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "";
  const totalSeconds = Math.floor(durationMs / 1_000);
  if (totalSeconds === 0) return "< 1 秒";
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const seconds = totalSeconds % 60;
  return `${hours ? `${hours} 小时 ` : ""}${hours || minutes ? `${minutes} 分 ` : ""}${seconds} 秒`;
}

function updateWorkProcess(turn) {
  const process = turn?.process;
  if (!process) return;
  const { status } = process;
  process.details.dataset.status = status;
  const count = process.steps.size;
  const time = status === "completed" ? formatWorkDuration(process.durationMs)
    : status === "running" && state.connected && state.workingSeconds !== null ? `${state.workingSeconds} 秒` : "";
  const label = status === "running" ? currentWorkLabel(turn) : ({
    completed: "已完成",
    aborted: "已停止",
    denied: "未获授权",
    failed: "未能完成",
    unsynced: "状态未同步",
  })[status] ?? "工作过程";
  const meta = [count > 0 ? `${count} 项操作` : "", time]
    .filter(Boolean).join(" · ");
  if (process.summaryText.textContent !== label) process.summaryText.textContent = label;
  if (process.summaryMeta.textContent !== meta) process.summaryMeta.textContent = meta;
  process.empty.hidden = count > 0;
  if (turn === state.liveTurn) updateComposerActivity();
}

function handleWorkSummaryVisibility(entries) {
  for (const entry of entries) {
    if (entry.target === observedWorkSummary) workSummaryVisible = entry.isIntersecting;
  }
  updateComposerActivity();
}

function updateComposerActivity() {
  const process = state.liveTurn?.process;
  const summary = process?.status === "running" ? process.summary : null;
  if (summary !== observedWorkSummary) {
    if (observedWorkSummary) workSummaryObserver.unobserve(observedWorkSummary);
    observedWorkSummary = summary;
    workSummaryVisible = true;
    if (summary) workSummaryObserver.observe(summary);
  }
  const hidden = !summary || workSummaryVisible;
  if (composerActivity.hidden !== hidden) composerActivity.hidden = hidden;
  composerActivity.classList.toggle("is-working", !hidden && state.connected && state.currentRequestKey === null);
  if (hidden) return;
  const label = process.summaryText.textContent;
  if (composerActivityLabel.textContent !== label) composerActivityLabel.textContent = label;
}

function toolDetailPre(value) {
  const pre = document.createElement("pre");
  pre.textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return pre;
}

function appendToolDetail(element, label, value) {
  if (value === undefined) return;
  const heading = document.createElement("div");
  heading.textContent = label;
  element.append(heading, toolDetailPre(value));
}

function appendToolMetadata(element, label, value, valueTag = "span") {
  const row = document.createElement("div");
  row.className = "work-tool-meta";
  const name = document.createElement("span");
  name.textContent = label;
  const content = document.createElement(valueTag);
  content.textContent = value;
  row.append(name, content);
  element.append(row);
}

function isMultilineToolArgument(value) {
  return typeof value === "string" && /[\r\n]/.test(value);
}

function appendToolArguments(element, args) {
  const fields = args && typeof args === "object" && !Array.isArray(args) ? Object.entries(args) : [];
  if (fields.length === 0) {
    appendToolDetail(element, "参数", args);
    return;
  }

  const heading = document.createElement("div");
  heading.textContent = "参数";
  const list = document.createElement("dl");
  list.className = "work-tool-args";
  for (const [key, value] of fields) {
    const field = document.createElement("div");
    field.className = "work-tool-arg";
    const term = document.createElement("dt");
    const name = document.createElement("code");
    name.textContent = key;
    term.append(name);
    const content = document.createElement("dd");
    if (isMultilineToolArgument(value) || (value !== null && typeof value === "object")) {
      content.className = "work-tool-arg-block";
      content.append(toolDetailPre(value));
    } else {
      const code = document.createElement("code");
      code.textContent = JSON.stringify(value);
      content.append(code);
    }
    field.append(term, content);
    list.append(field);
  }
  element.append(heading, list);
}

function toolResultDisplayValue(result) {
  // Live events carry a tool result envelope; history has just the content blocks.
  const blocks = Array.isArray(result) ? result : result?.content;
  if (Array.isArray(blocks)) {
    const text = toolResultText(blocks);
    if (text) return text;
    if (blocks.some((block) => block?.type === "image")) return "图片结果";
  }
  return result?.structuredContent !== undefined ? result.structuredContent : result;
}

function renderToolDetails(step) {
  if (!step.details.open) return;
  step.body.replaceChildren();
  appendToolMetadata(step.body, "工具", step.name, "code");
  if (step.argumentsBytes === undefined) appendToolArguments(step.body, step.args);
  else appendToolMetadata(step.body, "参数", `历史未保留参数（${step.argumentsBytes} 字节）`);
  appendToolDetail(step.body, "最新进度", step.partialResult);
  appendToolDetail(step.body, "结果", toolResultDisplayValue(step.result));
  appendToolDetail(step.body, "错误", step.error);
  if (step.durationMs !== undefined) appendToolMetadata(step.body, "耗时", `${step.durationMs} 毫秒`);
  if (step.historyNote !== undefined) appendToolMetadata(step.body, "备注", step.historyNote);
}

function createWorkStep(name) {
  const element = document.createElement("li");
  element.className = "work-step";
  const details = document.createElement("details");
  details.className = "work-tool";
  const summary = document.createElement("summary");
  const title = document.createElement("span");
  const statusText = document.createElement("span");
  statusText.className = "work-tool-status";
  const body = document.createElement("div");
  body.className = "work-tool-body";
  summary.append(title, statusText);
  details.append(summary, body);
  element.appendChild(details);
  const step = { name, label: toolLabel(name), element, summary, title, statusText, details, body };
  details.addEventListener("toggle", () => {
    if (details.open) renderToolDetails(step);
    else body.replaceChildren();
  });
  return step;
}

function updateWorkStep(process, step) {
  const outcome = step.outcome ?? (process.status === "running" && process.activeSteps.has(step) ? "running" : "unknown");
  const nested = Boolean(step.parentId || step.rootId);
  step.element.classList.toggle("is-nested", nested);
  step.title.textContent = step.label;
  step.statusText.textContent = ({
    running: "进行中",
    completed: "已完成",
    failed: "失败",
    denied: "未获授权",
    unknown: "未收到结果",
  })[outcome];
  step.summary.setAttribute("aria-label", `${nested ? "子操作：" : ""}${step.label}，${step.statusText.textContent}`);
  step.element.classList.toggle("is-running", outcome === "running");
  step.element.classList.toggle("is-denied", outcome === "denied");
  step.element.classList.toggle("is-unknown", outcome === "unknown");
  step.element.classList.toggle("is-error", outcome === "failed"
    && (process.status === "running" || process.status === "failed"));
}

function recordTool(turn, id, name, fields, timestamp = Date.now()) {
  const process = ensureWorkProcess(turn, timestamp);
  let step = process.steps.get(id);
  if (!step) {
    step = createWorkStep(name);
    process.steps.set(id, step);
    process.stepsElement.appendChild(step.element);
  }
  Object.assign(step, fields);
  if (step.outcome === undefined) process.activeSteps.add(step);
  else process.activeSteps.delete(step);
  updateWorkStep(process, step);
  renderToolDetails(step);
  updateWorkProcess(turn);
  afterContentChange();
}

function finishWorkProcess(turn, status, durationMs) {
  if (!turn?.process) return;
  if (turn.process.steps.size === 0) {
    turn.process.details.remove();
    turn.process = null;
    if (turn === state.liveTurn) updateComposerActivity();
    return;
  }
  const steps = [...turn.process.steps.values()];
  turn.process.status = status !== "aborted" && status !== "unsynced" && steps.some((step) => step.outcome === "denied")
    ? "denied"
    : status;
  turn.process.durationMs = durationMs;
  for (const step of steps) updateWorkStep(turn.process, step);
  updateWorkProcess(turn);
}

function finishHistoricalWorkProcess(turn) {
  if (!turn?.process) return;
  const finalText = turn.assistantBubble?.text;
  finishWorkProcess(
    turn,
    typeof finalText === "string" && finalText.trim() !== "" ? "completed" : "unknown",
    turn.historyDurationMs,
  );
}

function newTurnContext(rawMessage = null, userRow = null) {
  return {
    id: null,
    rawMessage,
    userRow,
    assistantBubble: null,
    process: null,
    historyDurationMs: undefined,
    pendingSubmission: false,
  };
}

function ensureLiveTurn(turnId, rawMessage = null, userRow = null) {
  if (
    state.liveTurn?.pendingSubmission
    && state.currentTurnClientId !== state.clientId
  ) {
    discardLiveTurn();
  }
  if (state.liveTurn && (state.liveTurn.id === turnId || state.liveTurn.id === null)) {
    state.liveTurn.id = turnId;
    state.liveTurn.pendingSubmission = false;
    return state.liveTurn;
  }
  finishWorkProcess(state.liveTurn, "unsynced");
  const historyTurn = state.historyLastTurn;
  if (historyTurn?.id === turnId) {
    state.liveTurn = historyTurn;
    state.liveTurn.pendingSubmission = false;
    if (state.liveTurn.process) {
      state.liveTurn.process.status = "running";
      for (const step of state.liveTurn.process.activeSteps) updateWorkStep(state.liveTurn.process, step);
    }
  } else {
    state.liveTurn = newTurnContext(rawMessage, userRow);
    state.liveTurn.id = turnId;
  }
  return state.liveTurn;
}

function bindPendingHistoryTurn(event) {
  if (!state.historyTurnPendingBinding) return false;
  state.historyTurnPendingBinding = false;
  const historyTurn = state.historyLastTurn;
  if (
    !historyTurn
    || historyTurn.rawMessage === null
    || (event.message !== undefined && historyTurn.rawMessage !== event.message)
  ) return false;

  historyTurn.id = event.turnId;
  state.lastRenderedUserTurnId = event.turnId;
  return true;
}

function renderTurnUserMessage(event) {
  const historyBound = bindPendingHistoryTurn(event);
  if (event.status !== "running" || event.message === undefined) return;
  if (historyBound || state.lastRenderedUserTurnId === event.turnId) return;

  const optimisticTurn = state.liveTurn;
  const matchesOptimisticTurn = optimisticTurn?.rawMessage === event.message
    && (
      optimisticTurn.id === event.turnId
      || (
        optimisticTurn.id === null
        && optimisticTurn.pendingSubmission
        && event.clientId === state.clientId
      )
    );
  state.lastRenderedUserTurnId = event.turnId;
  return matchesOptimisticTurn ? optimisticTurn.userRow : appendUserTimelineMessage(event.message);
}

function renderStatus() {
  updateWorkProcess(state.liveTurn);
  statusElement.classList.toggle("is-disconnected", !state.connected);
  statusElement.classList.toggle("is-busy", state.connected && state.running);
  if (state.booting) {
    statusText.textContent = "正在连接";
    return;
  }
  if (!state.connected) {
    statusText.textContent = "正在连接";
    return;
  }
  if (!state.running) {
    statusText.textContent = "在线";
    return;
  }
  if (state.aborting) {
    statusText.textContent = "正在停止";
    return;
  }
  const label = WORKING_PHASE_LABELS[state.workingPhase] ?? "正在处理";
  if (state.workingSeconds === null) {
    statusText.textContent = label;
    return;
  }
  const seconds = document.createElement("span");
  seconds.className = "status-seconds";
  seconds.textContent = String(state.workingSeconds);
  statusText.replaceChildren(`${label} · `, seconds, " 秒");
}

function focusMessageInput() {
  if (!window.matchMedia("(pointer: fine)").matches) return;
  if (state.booting || !state.connected || state.running || state.submitting) return;
  requestAnimationFrame(() => {
    if (state.booting || !state.connected || state.running || state.submitting) return;
    messageInput.focus({ preventScroll: true });
  });
}

function canUploadFiles() {
  return state.connected && !state.booting && !state.running && !state.submitting && !state.uploading;
}

function updateComposer() {
  const unavailable = state.booting || !state.connected;
  const running = state.running || state.submitting;
  messageInput.disabled = unavailable || running;
  uploadButton.disabled = !canUploadFiles();
  actionButton.classList.toggle("is-stop", running);
  actionButton.setAttribute("aria-label", running ? "停止" : "发送");
  actionButton.title = running ? "停止" : "发送";
  actionButton.type = running ? "button" : "submit";
  actionButton.disabled = unavailable
    || (running
      ? state.currentTurnId === null || state.aborting
      : state.uploading
        || (messageInput.value.trim().length === 0 && state.pendingUploads.length === 0));
  for (const control of modalBackdrop.querySelectorAll("button, input, textarea")) {
    control.disabled = !state.connected
      || state.respondingRequestKey !== null
      || control.dataset.requiresSelection === "true";
  }
}

function setConnection(connected, { showBanner = true } = {}) {
  const process = state.liveTurn?.process;
  if (!connected && state.connected && process?.status === "running") {
    // The next SSE connection will not replay missed tool events.
    const active = [...process.activeSteps];
    process.activeSteps.clear();
    for (const step of active) updateWorkStep(process, step);
  }
  state.connected = connected;
  connectionBanner.hidden = connected || state.booting || !showBanner;
  renderStatus();
  updateComposer();
  if (connected) focusMessageInput();
}

function setRunning(running) {
  state.running = running;
  if (!running) {
    state.currentTurnId = null;
    state.currentTurnClientId = null;
    state.aborting = false;
    state.workingPhase = "processing";
    state.workingSeconds = null;
  }
  renderStatus();
  updateComposer();
  if (!running) focusMessageInput();
}

function reconcileCompletedOutput(output) {
  if (typeof output !== "string" || output.length === 0) return;
  const turn = state.liveTurn;
  if (turn?.assistantBubble) {
    const currentText = turn.assistantBubble.text;
    if (currentText === output || !output.startsWith(currentText)) return;
    if (turn.assistantBubble.renderFrame !== undefined) {
      cancelAnimationFrame(turn.assistantBubble.renderFrame);
      turn.assistantBubble.renderFrame = undefined;
    }
    turn.assistantBubble.text = output;
    renderAssistantMarkdown(turn.assistantBubble.bubble, turn.assistantBubble.text);
    state.lastAssistantText = output;
    afterContentChange();
    return;
  }
  if (turn) {
    turn.assistantBubble = appendMessage("assistant", output);
    return;
  }
  if (state.lastAssistantText !== output) appendMessage("assistant", output);
}

function closeModal() {
  modalBackdrop.hidden = true;
  modalTitle.textContent = "";
  modalMessage.textContent = "";
  modalMessage.hidden = true;
  modalControl.replaceChildren();
  modalActions.replaceChildren();
  modalObserver.hidden = true;
  state.currentRequestKey = null;
  state.respondingRequestKey = null;
  updateWorkProcess(state.liveTurn);
}

function onTurn(event) {
  if (event.status === "running" || event.status === "aborting") {
    state.currentTurnId = event.turnId;
    if (event.status === "running") {
      state.currentTurnClientId = event.clientId ?? null;
      if (state.submitting && event.clientId === state.clientId) {
        state.observedSubmissionTurnId = event.turnId;
      }
      state.aborting = false;
      state.workingPhase = "reading";
    } else {
      state.aborting = true;
    }
    const userRow = renderTurnUserMessage(event);
    const turn = ensureLiveTurn(event.turnId, event.message ?? null, userRow);
    ensureWorkProcess(turn);
    setRunning(true);
    return;
  }

  state.historyTurnPendingBinding = false;
  const turn = state.liveTurn;
  finishWorkProcess(turn, event.status, turn?.id === event.turnId ? event.durationMs : undefined);
  if (event.status === "completed") reconcileCompletedOutput(event.output);
  appendTerminalNotice(event.status);
  closeModal();
  state.lastTerminalTurnId = event.turnId;
  state.liveTurn = null;
  setRunning(false);
}

function appendTerminalNotice(status) {
  if (status === "failed") appendSystemNotice("这次没有处理成功，请重试。", "error");
  if (status === "aborted") appendSystemNotice("已停止");
}

function handleToolEvent(event) {
  if (typeof event.turnId !== "string" || event.turnId !== state.currentTurnId) return;
  const turn = ensureLiveTurn(event.turnId);
  const parent = event.parentToolCallId ? { parentId: event.parentToolCallId } : {};
  const args = event.args === undefined ? {} : { args: event.args };
  if (event.phase === "started") {
    if (!event.parentToolCallId) turn.assistantBubble = null;
    recordTool(turn, event.toolCallId, event.name, { ...parent, ...args });
  } else if (event.phase === "updated") {
    recordTool(turn, event.toolCallId, event.name, { ...parent, ...args, partialResult: event.partialResult });
  } else if (event.phase === "completed") {
    recordTool(turn, event.toolCallId, event.name, {
      ...parent,
      partialResult: undefined,
      result: event.result,
      outcome: toolResultOutcome(event.result, event.isError, event.name),
    });
    if (event.name === "exec_command" && !event.isError) {
      appendArtifactResult(event.result?.details?.artifact);
    }
  }
}

function modalButton(label, primary, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `modal-button${primary ? " is-primary" : ""}`;
  button.textContent = label;
  button.addEventListener("click", onClick);
  return button;
}

function friendlyOptionLabel(option) {
  const labels = {
    "Allow once": "仅本次允许",
    "Allow this command for this session": "本会话允许此命令",
    "Allow this tool for this session": "本会话允许此工具",
    "Allow all tools from this server for this session": "本会话允许此服务的所有工具",
    Deny: "拒绝",
    "Trust this project": "信任此工作区",
    "Trust for this session only": "仅本次会话信任",
    "Do not trust this project": "不信任此工作区",
    "Do not trust for this session only": "本次会话不信任",
  };
  if (labels[option]) return labels[option];
  const parentMatch = /^Trust parent folder \((.*)\)$/i.exec(option);
  if (parentMatch) return `信任上级目录（${parentMatch[1]}）`;
  return option;
}

function friendlyRequest(request) {
  const title = request.title.trim();

  if (request.method === "confirm") {
    if (/^Apply\b/i.test(title)) {
      return { title: "确认修改文件", message: request.message };
    }
    if (/^Run destructive command\?$/i.test(title)) {
      const command = request.message.split("\n\n", 1)[0];
      return {
        title: "确认高风险操作",
        message: `${command}\n\n这条命令可能删除数据或改变系统、进程状态。`,
      };
    }
    if (/^Enable full access\?$/i.test(title)) {
      return {
        title: "确认开启完整权限",
        message: "之后的命令将在主机上使用不受限制的文件系统和网络权限。请只在可信工作区使用。",
      };
    }
    if (/^Undo\s+.+\?$/i.test(title)) {
      const files = request.message.split("\n\n", 1)[0];
      const force = /--force will overwrite/i.test(request.message);
      return {
        title: "确认撤销修改",
        message: force
          ? `将恢复以下文件：\n${files}\n\n--force 会覆盖检查点之后的修改。`
          : `将恢复以下文件：\n${files}\n\n检查点之后的修改不会被覆盖；如需覆盖，请使用 --force。`,
      };
    }
    const toolMatch = /^Allow\s+(.+?)\??$/i.exec(title);
    if (toolMatch) {
      const toolName = toolMatch[1].trim();
      const label = toolLabel(toolName);
      if (toolName === "exec_command" && request.message.trim()) {
        return {
          title: `需要${label}`,
          message: request.message,
          messageStyle: "command",
        };
      }
      return {
        title: `需要${label}`,
        message: `${agentName} 需要你的确认才能继续${label}。`,
      };
    }
    if (title === "Continue?") return { title: "确认继续", message: request.message };
    return { title: request.title, message: request.message };
  }

  if (request.method === "select") {
    if (title.startsWith("Allow MCP tool?\n")) {
      return { title: "确认 MCP 工具调用", message: title.slice("Allow MCP tool?\n".length), highlightReadOnlyHint: true };
    }
    const accessMatch = /^(Allow network access\?|Allow unrestricted host access\?)\n([\s\S]*)$/i.exec(title);
    if (accessMatch) {
      const network = /^Allow network/i.test(accessMatch[1]);
      const details = accessMatch[2];
      const currentMatch = /\nCurrent:\s*([\s\S]*)$/i.exec(details);
      const command = currentMatch ? details.slice(0, currentMatch.index) : details;
      const current = currentMatch ? `\n\n当前权限：${currentMatch[1]}` : "";
      return {
        title: network ? "需要授权网络访问" : "需要授权主机访问",
        message: `${command}${current}`,
        messageStyle: "command",
      };
    }
    const trustMatch = /^Trust this DSCode project\?\n([\s\S]*)$/i.exec(title);
    if (trustMatch) {
      return {
        title: "是否信任此工作区？",
        message: trustMatch[1].replace(
          "Trusted projects may load local settings, instructions, skills, hooks, MCP servers, packages, and extensions.",
          "信任后，项目可以加载本地设置、指令、技能、钩子、MCP 服务、包和扩展。",
        ),
      };
    }
    if (title === "Select a model provider") {
      return { title: "选择模型提供商" };
    }
    return { title: request.title };
  }

  if (request.method === "input" && title === "DeepSeek API base URL") {
    return { title: "设置 DeepSeek API 地址" };
  }
  return { title: request.title, message: request.message };
}

async function respondToRequest(request, response) {
  const requestKey = state.currentRequestKey;
  if (requestKey === null || state.respondingRequestKey === requestKey) return;
  state.respondingRequestKey = requestKey;
  updateComposer();
  const result = await api(
    `/v1/sessions/${state.sessionId}/ui-requests/${request.id}/responses`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(response),
    },
  );
  if (state.currentRequestKey !== requestKey) return;
  state.respondingRequestKey = null;
  if (result.ok) {
    closeModal();
  } else {
    updateComposer();
    appendSystemNotice("处理过程中出现了问题，请重试。", "error");
  }
}

function showUiRequest(request, turnId) {
  if (turnId !== state.currentTurnId) return;
  const key = `${turnId}:${request.id}`;
  if (state.currentRequestKey === key) return;
  closeModal();
  state.currentRequestKey = key;
  updateWorkProcess(state.liveTurn);
  const friendly = friendlyRequest(request);
  modalTitle.textContent = friendly.title;
  const messageStyle = friendly.messageStyle ?? (/^Apply\b/i.test(request.title.trim()) ? "diff" : "");
  modalMessage.classList.toggle("is-diff", messageStyle === "diff");
  modalMessage.classList.toggle("is-command", messageStyle === "command");
  const owner = state.currentTurnClientId === state.clientId;

  if (friendly.message) {
    modalMessage.textContent = friendly.message;
    const hint = friendly.highlightReadOnlyHint && /^Read-only hint: (true|false|Not provided)(?= —)/m.exec(friendly.message);
    if (hint) {
      const start = hint.index + "Read-only hint: ".length;
      const value = document.createElement("strong");
      value.className = "mcp-hint-value";
      value.textContent = hint[1];
      modalMessage.replaceChildren(
        document.createTextNode(friendly.message.slice(0, start)),
        value,
        document.createTextNode(friendly.message.slice(start + hint[1].length)),
      );
    }
    modalMessage.hidden = false;
  }

  if (!owner) {
    modalObserver.hidden = false;
    modalBackdrop.hidden = false;
    updateComposer();
    return;
  }

  if (request.method === "confirm") {
    modalActions.append(
      modalButton("取消", false, () => void respondToRequest(request, { confirmed: false })),
      modalButton("确认", true, () => void respondToRequest(request, { confirmed: true })),
    );
  } else if (request.method === "select") {
    let selected = null;
    const confirm = modalButton("确认", true, () => {
      if (selected !== null) void respondToRequest(request, { value: selected });
    });
    confirm.dataset.requiresSelection = "true";
    confirm.disabled = true;
    for (const option of request.options) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "select-option";
      button.textContent = friendlyOptionLabel(option);
      button.addEventListener("click", () => {
        selected = option;
        for (const sibling of modalControl.children) sibling.classList.remove("is-selected");
        button.classList.add("is-selected");
        confirm.dataset.requiresSelection = "false";
        confirm.disabled = false;
      });
      modalControl.appendChild(button);
    }
    modalActions.append(
      modalButton("取消", false, () => void respondToRequest(request, { cancelled: true })),
      confirm,
    );
  } else {
    const field = document.createElement(request.method === "editor" ? "textarea" : "input");
    if (field instanceof HTMLInputElement) field.type = "text";
    field.placeholder = request.placeholder ?? "";
    field.value = request.prefill ?? "";
    modalControl.appendChild(field);
    modalActions.append(
      modalButton("取消", false, () => void respondToRequest(request, { cancelled: true })),
      modalButton("确认", true, () => void respondToRequest(request, { value: field.value })),
    );
    requestAnimationFrame(() => field.focus());
  }
  modalBackdrop.hidden = false;
  updateComposer();
}

function handleUiEvent(event) {
  if (event.method === "notify") {
    const kind = event.level === "error"
      ? "error"
      : event.level === "warning"
        ? "warning"
        : "info";
    appendSystemNotice(event.message, kind);
  } else if (event.method === "working_message") {
    if (event.message === undefined) {
      state.workingSeconds = null;
    } else {
      const match = /Working \((\d+)s\b/.exec(event.message);
      state.workingSeconds = match ? Number(match[1]) : null;
    }
    renderStatus();
  }
}

function addCurrentStreamListener(source, type, listener) {
  source.addEventListener(type, (event) => {
    if (state.stream !== source) return;
    state.lastEventAt = Date.now();
    listener(event);
  });
}

function resyncHistory() {
  state.stream?.close();
  state.stream = null;
  setConnection(false, { showBanner: false });
  void reconnect({ refreshHistory: true });
}

function openStream() {
  state.stream?.close();
  const source = openWebEvents(`/v1/sessions/${state.sessionId}/events?history=1`);
  state.stream = source;
  state.lastEventAt = Date.now();
  // The first frame fences the REST snapshot. Discard this stream on a gap
  // rather than mixing events from it into a newer snapshot.
  addCurrentStreamListener(source, "history", (event) => {
    if (!chatHistory.matches(JSON.parse(event.data).version)) {
      resyncHistory();
      return;
    }
    state.reconnectDue = false;
    state.booting = false;
    setConnection(true);
  });
  source.addEventListener("error", () => {
    if (state.stream !== source) return;
    source.close();
    state.stream = null;
    state.reconnectDue = true;
    state.booting = false;
    closeModal();
    setConnection(false, { showBanner: false });
    void reconnect();
  });
  addCurrentStreamListener(source, "ping", () => {});
  addCurrentStreamListener(source, "turn", (event) => {
    const turn = JSON.parse(event.data);
    const row = state.liveTurn?.userRow;
    onTurn(turn);
    if (turn.status === "running" || turn.status === "aborting") return;
    if (!chatHistory.commit(turn.history)) {
      resyncHistory();
      return;
    }
    if (row) row.dataset.cursor = turn.history.previous;
    messagesElement.append(stableEnd);
  });
  addCurrentStreamListener(source, "activity", (event) => {
    const data = JSON.parse(event.data);
    if (data.turnId !== state.currentTurnId) return;
    state.workingPhase = data.phase;
    renderStatus();
  });
  addCurrentStreamListener(source, "assistant_text_delta", (event) => {
    streamAssistantDelta(JSON.parse(event.data));
  });
  addCurrentStreamListener(source, "tool", (event) => handleToolEvent(JSON.parse(event.data)));
  addCurrentStreamListener(source, "checkpoint_diff", (event) => {
    appendCheckpointDiff(JSON.parse(event.data));
  });
  addCurrentStreamListener(source, "ui_request", (event) => {
    const data = JSON.parse(event.data);
    showUiRequest(data.request, data.turnId);
  });
  addCurrentStreamListener(source, "extension_error", () => {
    appendSystemNotice("处理过程中出现了问题，请重试。", "error");
  });
  addCurrentStreamListener(source, "ui_event", (event) => {
    handleUiEvent(JSON.parse(event.data).event);
  });
}

function startWatchdog() {
  if (state.watchdog !== null) return;
  state.watchdog = setInterval(() => {
    if (
      state.reconnectDue
      || state.historySyncDue
      || Date.now() - state.lastEventAt > STALE_MS
    ) {
      state.reconnectDue = false;
      setConnection(false, { showBanner: false });
      void reconnect();
    }
  }, WATCHDOG_MS);
}

function reconcileSessionStatus(session) {
  state.sessionId = session.id;
  if (session.status === "idle") state.historyTurnPendingBinding = false;
  if (session.status !== "idle" || !state.running) return;

  finishWorkProcess(state.liveTurn, "unsynced");
  closeModal();
  setRunning(false);
}

async function activateSession(entry) {
  if (entry.active) {
    reconcileSessionStatus(entry.session);
    return true;
  }
  const resumeSessionId = state.sessionChange?.command === "/clear"
    ? null
    : state.sessionId ?? entry.session?.id;
  const body = {
    workspaceId: entry.workspaceId,
    ...(resumeSessionId ? { resumeSessionId } : {}),
  };
  const response = await jsonPost("/v1/sessions", body);
  if (response.ok) {
    reconcileSessionStatus(response.body);
    return true;
  }
  if (response.status === 409) {
    const retry = await api(`/v1/sessions?workspaceId=${webWorkspaceKey(state.workspaceId)}`);
    const active = retry.ok ? retry.body.sessions[0] : null;
    if (active?.active) {
      reconcileSessionStatus(active.session);
      return true;
    }
  }
  return false;
}

async function attachSession() {
  // DELETE closes SSE before disposal finishes; reconnect must await its result.
  if (state.sessionChange) {
    const response = await state.sessionChange.deletion;
    if (!response.ok) {
      state.sessionChange = null;
      appendSystemNotice(`删除会话失败：${response.body?.error ?? response.status}`, "error");
      return false;
    }
  }
  const listing = await api(`/v1/sessions?workspaceId=${webWorkspaceKey(state.workspaceId)}`);
  if (!listing.ok) return false;
  const entry = listing.body.sessions[0];
  if (!entry) return false;
  if (!(await activateSession(entry))) return false;
  state.sessionChange = null;
  return true;
}

function renderHistoryMessage(message, currentTurn) {
  if (message.role === "user") {
    finishHistoricalWorkProcess(currentTurn);
    const raw = message.content.map((block) => block.text).join("\n");
    const row = appendUserTimelineMessage(raw, message.timestamp);
    if (message.cursor) row.dataset.cursor = message.cursor;
    return newTurnContext(raw, row);
  }
  if (message.role === "assistant") {
    const turn = currentTurn ?? newTurnContext();
    turn.historyDurationMs = message.turnDurationMs;
    for (const block of message.content) {
      if (block.type === "text") {
        turn.assistantBubble = appendMessage("assistant", block.text, message.timestamp);
      } else if (block.type === "toolCall") {
        turn.assistantBubble = null;
        recordTool(turn, block.id, block.name, { args: block.arguments }, message.timestamp);
      }
    }
    return turn;
  }
  if (message.role === "toolResult") {
    const turn = currentTurn ?? newTurnContext();
    recordTool(turn, message.toolCallId, message.toolName, {
      result: message.content,
      outcome: toolResultOutcome(message.content, message.isError, message.toolName),
      historyNote: message.nestedCalls?.complete === false ? "部分子操作的记录不完整。" : undefined,
    }, message.timestamp);
    appendArtifactResult(message.artifact, message.timestamp);
    for (const call of message.nestedCalls?.calls ?? []) {
      recordTool(turn, call.id, call.name, {
        rootId: message.toolCallId,
        args: call.arguments,
        argumentsBytes: call.argumentsBytes,
        error: call.error,
        durationMs: call.durationMs,
        historyNote: "子操作的完整结果未写入历史。",
        outcome: call.status === "unfinished" ? "unknown" : toolResultOutcome(call.error, call.status === "error", call.name),
      }, message.timestamp);
    }
    return turn;
  }
  if (message.role === "compactionSummary") {
    finishHistoricalWorkProcess(currentTurn);
    appendSystemNotice("较早的对话已整理为记忆", "info", message.timestamp, {
      showTimeSeparator: false,
    });
    return null;
  }
  return currentTurn;
}

async function renderHistory(options = {}) {
  return chatHistory.sync(state.sessionId, options);
}

function showEarlier(status) {
  earlierButton.hidden = status === "hidden";
  earlierButton.disabled = status === "loading";
  earlierButton.textContent = status === "loading" ? "正在加载…"
    : status === "retry" ? "加载失败，点击重试" : "加载更早的消息";
}

function historyFragment({ messages, page }, prepend) {
  const fragment = document.createDocumentFragment();
  state.historyBuffer = fragment;
  let currentTurn = null;
  try {
    for (const [index, message] of messages.entries()) {
      if (!prepend && index === page.mutableFrom) fragment.append(stableEnd);
      currentTurn = renderHistoryMessage(message, currentTurn);
    }
    finishHistoricalWorkProcess(currentTurn);
    if (!prepend) {
      appendTerminalNotice(page.terminal?.status);
      if (page.mutableFrom === null) fragment.append(stableEnd);
    }
    return { fragment, currentTurn };
  } finally {
    state.historyBuffer = null;
  }
}

function prependHistory(result) {
  const first = messagesElement.firstElementChild;
  const separator = first?.classList.contains("time-separator") ? first : null;
  const anchor = separator ? separator.nextElementSibling : first;
  const anchorTop = anchor?.getBoundingClientRect().top;
  const previousSeparator = state.lastTimeSeparatorTimestamp;
  const previousAssistant = state.lastAssistantText;
  state.lastTimeSeparatorTimestamp = null;
  const { fragment } = historyFragment(result, true);
  const earlierTime = state.lastTimeSeparatorTimestamp;
  state.lastTimeSeparatorTimestamp = previousSeparator;
  state.lastAssistantText = previousAssistant;
  const firstTime = Number(separator?.dataset.timestamp);
  if (separator && earlierTime !== null && localDateKey(earlierTime) === localDateKey(firstTime)
    && firstTime - earlierTime < TIME_SEPARATOR_INTERVAL_MS) {
    separator.remove();
    if (previousSeparator === firstTime) state.lastTimeSeparatorTimestamp = earlierTime;
  }
  messagesElement.prepend(fragment);
  earlierButton.hidden = !result.page.hasEarlier;
  if (anchor) scroller.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
  lastScrollTop = scroller.scrollTop;
  updateJumpLatestButton();
}

function renderHistoryPage(mode, result, { preserveScroll, preserveBrowserScroll } = {}) {
  if (mode === "prepend") return prependHistory(result);
  const previousScrollTop = scroller.scrollTop;
  discardLiveTurn();
  if (mode === "replace") {
    resetTimeline();
    state.followLatest = !preserveBrowserScroll && (!preserveScroll || state.followLatest);
  } else {
    // Everything after the marker is provisional (including a streamed
    // reply). Leave the stable DOM and expanded tool cards untouched.
    while (stableEnd.nextSibling) stableEnd.nextSibling.remove();
    const separator = [...messagesElement.querySelectorAll(".time-separator")].at(-1);
    state.lastTimeSeparatorTimestamp = separator ? Number(separator.dataset.timestamp) : null;
  }
  const { page } = result;
  const { fragment, currentTurn } = historyFragment(result, false);
  messagesElement.append(fragment);
  state.lastTerminalTurnId = page.terminal?.turnId ?? null;
  state.historyLastTurn = currentTurn;
  state.historyTurnPendingBinding = page.mutableFrom !== null && currentTurn?.rawMessage != null;
  state.lastRenderedUserTurnId = null;
  if (!page.active && state.running) setRunning(false);
  if (!messagesElement.childElementCount && !page.active) {
    appendMessage(
      "assistant",
      `你好，我是 ${agentName}。有什么需要我帮忙的？`,
      Date.now(),
      { forceScroll: !preserveBrowserScroll },
    );
  }
  if (mode === "replace") configureTimelineRetention();
  if (preserveBrowserScroll) {
    requestAnimationFrame(() => {
      state.followLatest = isNearBottom();
      updateJumpLatestButton();
    });
  } else if (preserveScroll && !state.followLatest) {
    scroller.scrollTop = previousScrollTop;
    updateJumpLatestButton();
  } else {
    afterContentChange(true);
  }
}

async function reconnect({ refreshHistory = false } = {}) {
  if (refreshHistory) state.historySyncDue = true;
  if (state.reconnecting) return;
  if (!state.historySyncDue && Date.now() - state.lastReconnectAt < RECONNECT_GAP_MS) {
    state.reconnectDue = true;
    return;
  }
  state.reconnecting = true;
  state.lastReconnectAt = Date.now();
  const shouldRefreshHistory = state.historySyncDue;
  const previousSessionId = state.sessionId;
  state.historySyncDue = false;
  try {
    state.stream?.close();
    state.stream = null;
    if (document.visibilityState === "hidden") {
      state.historySyncDue ||= shouldRefreshHistory;
      state.reconnectDue = true;
      return;
    }
    if (!(await attachSession())) {
      state.historySyncDue ||= shouldRefreshHistory;
      state.reconnectDue = true;
      setConnection(false);
      return;
    }
    if (document.visibilityState === "hidden") {
      state.historySyncDue ||= shouldRefreshHistory;
      state.reconnectDue = true;
      return;
    }
    if ((shouldRefreshHistory || state.sessionId !== previousSessionId) && !(await renderHistory({ preserveScroll: true }))) {
      state.historySyncDue = true;
      state.reconnectDue = true;
      setConnection(false);
      return;
    }
    if (document.visibilityState === "hidden") {
      state.reconnectDue = true;
      return;
    }
    openStream();
  } finally {
    state.reconnecting = false;
    if (
      state.historySyncDue
      && !state.reconnectDue
      && document.visibilityState !== "hidden"
    ) {
      state.lastReconnectAt = 0;
      queueMicrotask(() => void reconnect());
    }
  }
}

function resizeInput() {
  messageInput.style.height = "auto";
  messageInput.style.height = `${Math.min(messageInput.scrollHeight, MAX_INPUT_HEIGHT)}px`;
  messageInput.scrollTop = messageInput.scrollHeight;
}

function renderPendingUploads() {
  pendingAttachmentsElement.replaceChildren();
  state.pendingUploads.forEach((attachment, index) => {
    const card = document.createElement("div");
    card.className = "pending-attachment";
    const icon = document.createElement("span");
    icon.className = "attachment-icon";
    icon.textContent = "📎";
    const name = document.createElement("span");
    name.className = "attachment-name";
    name.textContent = attachment.name;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "remove-attachment";
    remove.setAttribute("aria-label", `移除附件 ${attachment.name}`);
    remove.textContent = "×";
    remove.addEventListener("click", () => {
      state.pendingUploads.splice(index, 1);
      renderPendingUploads();
      updateComposer();
    });
    card.append(icon, name, remove);
    pendingAttachmentsElement.appendChild(card);
  });
  if (state.uploadingFiles.length > 0) {
    const card = document.createElement("div");
    card.className = "pending-attachment is-uploading";
    card.setAttribute("role", "status");
    const spinner = document.createElement("span");
    spinner.className = "upload-spinner";
    spinner.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.className = "attachment-name";
    label.textContent = state.uploadingFiles.length === 1
      ? `正在上传 ${state.uploadingFiles[0].name}…`
      : `正在上传 ${state.uploadingFiles.length} 个文件…`;
    card.append(spinner, label);
    pendingAttachmentsElement.appendChild(card);
  }
}

function technicalPrompt(text, attachments) {
  const body = text.trim().length > 0 ? text : "请查看我上传的文件";
  if (attachments.length === 0) return body;
  return `[Uploaded files: ${attachments.map((item) => item.path).join(", ")}]\n${body}`;
}

function restoreSubmission(text, attachments) {
  messageInput.value = text;
  state.pendingUploads = attachments;
  renderPendingUploads();
  resizeInput();
}

function markSendFailed(message) {
  message.row.classList.add("is-failed");
  const stateLabel = document.createElement("span");
  stateLabel.className = "message-state";
  stateLabel.textContent = "发送失败";
  message.meta.appendChild(stateLabel);
}

function showPendingSubmission(prompt, userRow) {
  state.liveTurn = newTurnContext(prompt, userRow);
  state.liveTurn.pendingSubmission = true;
  ensureWorkProcess(state.liveTurn);
}

async function recoverMissingSession() {
  state.stream?.close();
  state.stream = null;
  setConnection(false, { showBanner: false });
  if (!(await attachSession())) {
    setConnection(false);
    return false;
  }
  if (!(await renderHistory({ preserveScroll: true }))) {
    setConnection(false);
    return false;
  }
  openStream();
  return true;
}

async function submitMessage() {
  if (state.running || state.submitting || state.uploading || !state.connected) return;
  const text = messageInput.value;
  const command = text.trim();
  if (command === "/reload" || command === "/clear") {
    messageInput.value = "";
    resizeInput();
    state.sessionChange = {
      command,
      deletion: api(`/v1/sessions/${state.sessionId}`, { method: "DELETE" }),
    };
    setConnection(false, { showBanner: false });
    state.lastReconnectAt = 0;
    void reconnect({ refreshHistory: command === "/clear" });
    return;
  }
  const attachments = [...state.pendingUploads];
  if (text.trim().length === 0 && attachments.length === 0) return;

  const prompt = technicalPrompt(text, attachments);
  let optimistic = appendMessage("user", prompt, Date.now(), { forceScroll: true });
  messageInput.value = "";
  state.pendingUploads = [];
  renderPendingUploads();
  resizeInput();
  state.submitting = true;
  state.observedSubmissionTurnId = null;
  showPendingSubmission(prompt, optimistic.row);
  updateComposer();

  let response = await jsonPost(`/v1/sessions/${state.sessionId}/turns`, {
    message: prompt,
    clientId: state.clientId,
  });
  if (response.status === 404 && response.body?.error === "session_not_found") {
    if (await recoverMissingSession()) {
      optimistic = appendMessage("user", prompt, Date.now(), { forceScroll: true });
      showPendingSubmission(prompt, optimistic.row);
      response = await jsonPost(`/v1/sessions/${state.sessionId}/turns`, {
        message: prompt,
        clientId: state.clientId,
      });
    }
  }

  state.submitting = false;
  if (!response.ok) {
    if (state.observedSubmissionTurnId !== null) {
      updateComposer();
      return;
    }
    if (state.liveTurn?.pendingSubmission) discardLiveTurn();
    markSendFailed(optimistic);
    restoreSubmission(text, attachments);
    if (response.status === 409) {
      appendSystemNotice(`${agentName} 正在处理其他消息，请稍后重新发送`, "warning");
    }
    updateComposer();
    focusMessageInput();
    return;
  }
  if (state.lastTerminalTurnId === response.body.id) {
    updateComposer();
    return;
  }
  state.currentTurnId = response.body.id;
  state.currentTurnClientId = state.clientId;
  state.lastRenderedUserTurnId = response.body.id;
  if (state.liveTurn?.id !== response.body.id) state.workingPhase = "reading";
  ensureWorkProcess(ensureLiveTurn(response.body.id, prompt, optimistic.row));
  setRunning(true);
}

async function abortTurn() {
  if (!state.running || state.currentTurnId === null || state.aborting) return;
  state.aborting = true;
  renderStatus();
  updateComposer();
  const response = await api(
    `/v1/sessions/${state.sessionId}/turns/${state.currentTurnId}/abort`,
    { method: "POST" },
  );
  if (!response.ok) {
    state.aborting = false;
    appendSystemNotice("暂时无法停止，请重试。", "error");
    renderStatus();
    updateComposer();
  }
}

const CLIPBOARD_IMAGE_EXTENSIONS = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
]);

function handleMessagePaste(event) {
  const clipboard = event.clipboardData;
  if (!clipboard) return;
  const files = Array.from(clipboard.files);
  if (files.length === 0) {
    for (const item of Array.from(clipboard.items)) {
      const file = item.kind === "file" ? item.getAsFile() : null;
      if (file) files.push(file);
    }
  }
  const images = files.filter((file) => CLIPBOARD_IMAGE_EXTENSIONS.has(file.type));
  if (images.length === 0) {
    if (canUploadFiles() && files.some((file) => file.type.startsWith("image/"))) {
      appendSystemNotice("不支持此剪贴板图片格式，请用「＋」选择文件。", "warning");
    }
    return;
  }
  if (state.uploading) {
    appendSystemNotice("正在上传附件，请稍后再粘贴图片。", "warning");
    return;
  }
  if (!canUploadFiles()) return;

  // The textarea can still handle any plain text in this paste natively.
  if (!clipboard.getData("text/plain")) event.preventDefault();
  return uploadFiles(images.map((image) => new File(
    [image], `clipboard-${randomUuid()}.${CLIPBOARD_IMAGE_EXTENSIONS.get(image.type)}`, { type: image.type },
  )));
}

async function uploadFiles(files) {
  if (files.length === 0 || !canUploadFiles()) return;
  state.uploading = true;
  state.uploadingFiles = [...files];
  renderPendingUploads();
  updateComposer();
  const form = new FormData();
  for (const file of files) form.append("files", file);
  const response = await api(`/v1/workspaces/${state.workspaceId}/files`, {
    method: "POST",
    body: form,
  });
  state.uploading = false;
  state.uploadingFiles = [];
  if (!response.ok) {
    renderPendingUploads();
    appendSystemNotice(
      response.status === 413 ? "文件太大，无法上传。" : "上传失败，请重试。",
      "error",
    );
    updateComposer();
    return;
  }
  state.pendingUploads.push(...response.body.files);
  renderPendingUploads();
  updateComposer();
}

function showFatal() {
  appElement.hidden = true;
  fatalScreen.hidden = false;
}

async function boot() {
  const parts = location.pathname.split("/");
  state.workspaceId = parts[1] === "chat" ? parts[2] : null;
  if (
    !state.workspaceId
    || !(await attachSession())
    || !(await renderHistory({ preserveBrowserScroll: isBackForwardNavigation() }))
  ) {
    showFatal();
    return;
  }
  openStream();
  startWatchdog();
}

earlierButton.addEventListener("click", () => void chatHistory.earlier(true));

// Treat following as sticky user intent. On iOS, content and composer resizing
// can emit scroll events even though the user did not move toward older messages.
scroller.addEventListener("scroll", () => {
  const scrollingDown = scroller.scrollTop > lastScrollTop;
  if (state.connected && scroller.scrollTop < lastScrollTop && scroller.scrollTop <= 200) {
    void chatHistory.earlier();
  }
  lastScrollTop = scroller.scrollTop;
  if (scroller.scrollTop <= 1) setHeaderCollapsed(false);
  if (state.scrollingToEarliest) {
    state.followLatest = false;
    updateJumpLatestButton();
    if (scroller.scrollTop <= 1) state.scrollingToEarliest = false;
    return;
  }
  if (pointerScrollTop !== null && scroller.scrollTop !== pointerScrollTop) {
    recordScrollIntent(scroller.scrollTop < pointerScrollTop ? "older" : "newer");
    pointerScrollTop = scroller.scrollTop;
  }
  if (state.scrollIntent === "older") {
    stopFollowingLatest();
  } else if (
    isAtBottom()
    && (state.followLatest || (state.scrollIntent === "newer" && scrollingDown))
  ) {
    state.followLatest = true;
    state.jumpingToLatest = false;
    state.scrollIntent = null;
    trimTimelineIfNeeded();
  }
  updateJumpLatestButton();
});

scroller.addEventListener("pointerdown", (event) => {
  state.jumpingToLatest = false;
  state.scrollingToEarliest = false;
  // Touch direction comes from touchmove; an automatic scroll must not overwrite it.
  pointerScrollTop = event.pointerType === "touch" ? null : scroller.scrollTop;
});

scroller.addEventListener("pointerup", () => {
  pointerScrollTop = null;
  if (isNearBottom()) trimTimelineIfNeeded();
});

scroller.addEventListener("pointercancel", () => {
  pointerScrollTop = null;
  if (isNearBottom()) trimTimelineIfNeeded();
});

scroller.addEventListener("wheel", (event) => {
  if (event.deltaY !== 0) recordScrollIntent(event.deltaY < 0 ? "older" : "newer");
}, { passive: true });

scroller.addEventListener("touchstart", (event) => {
  headerGestureDistance = 0;
  previousTouchY = event.touches[0]?.clientY ?? null;
}, { passive: true });

scroller.addEventListener("touchmove", (event) => {
  const currentTouchY = event.touches[0]?.clientY ?? null;
  if (
    currentTouchY !== null
    && previousTouchY !== null
    && currentTouchY !== previousTouchY
  ) {
    recordScrollIntent(currentTouchY > previousTouchY ? "older" : "newer");
    updateHeaderFromTouch(previousTouchY - currentTouchY);
  }
  previousTouchY = currentTouchY;
}, { passive: true });

scroller.addEventListener("touchend", () => {
  headerGestureDistance = 0;
  previousTouchY = null;
  if (isNearBottom()) trimTimelineIfNeeded();
  scheduleFollowLatest();
}, { passive: true });

scroller.addEventListener("touchcancel", () => {
  headerGestureDistance = 0;
  previousTouchY = null;
  if (isNearBottom()) trimTimelineIfNeeded();
  scheduleFollowLatest();
}, { passive: true });

jumpLatestButton.addEventListener("click", () => {
  state.followLatest = true;
  state.jumpingToLatest = true;
  state.scrollingToEarliest = false;
  state.scrollIntent = null;
  updateJumpLatestButton();
  trimTimelineIfNeeded();
  scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
});

scrollEarliestHotspot.addEventListener("click", scrollToEarliest);

compactHeaderMedia.addEventListener("change", () => {
  headerGestureDistance = 0;
  if (!compactHeaderMedia.matches) setHeaderCollapsed(false);
});

messageInput.addEventListener("input", () => {
  resizeInput();
  updateComposer();
});
messageInput.addEventListener("compositionstart", () => { state.composing = true; });
messageInput.addEventListener("compositionend", () => { state.composing = false; });
messageInput.addEventListener("paste", handleMessagePaste);
messageInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !state.composing && !event.isComposing) {
    event.preventDefault();
    void submitMessage();
  }
});

composerForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void submitMessage();
});

actionButton.addEventListener("click", (event) => {
  if (state.running || state.submitting) {
    event.preventDefault();
    void abortTurn();
  }
});

uploadButton.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => {
  const selected = [...fileInput.files];
  fileInput.value = "";
  void uploadFiles(selected);
});

function pauseConnection() {
  state.stream?.close();
  state.stream = null;
  if (state.watchdog !== null) clearInterval(state.watchdog);
  state.watchdog = null;
  if (followLatestFrame !== null) cancelAnimationFrame(followLatestFrame);
  followLatestFrame = null;
  setConnection(false, { showBanner: false });
  layoutResizeObserver.disconnect();
}

function resumeConnection(refreshHistory) {
  observeChatLayout();
  state.booting = false;
  state.reconnectDue = false;
  state.lastReconnectAt = 0;
  setConnection(false, { showBanner: false });
  startWatchdog();
  void reconnect({ refreshHistory });
}

let hiddenAt = document.visibilityState === "hidden" ? Date.now() : null;
let pageLifecyclePaused = false;

// Safari can freeze timers and EventSource delivery while the page is backgrounded.
// A running turn or a stale background interval gets one authoritative history sync;
// BFCache navigation remains on the DOM-preserving reconnect path below.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    hiddenAt ??= Date.now();
    return;
  }
  if (hiddenAt === null || pageLifecyclePaused) return;
  const hiddenDuration = Date.now() - hiddenAt;
  hiddenAt = null;
  if (!state.running && hiddenDuration < STALE_MS) return;
  pauseConnection();
  resumeConnection(true);
});

window.addEventListener("pagehide", () => {
  pageLifecyclePaused = true;
  hiddenAt = null;
  pauseConnection();
});
window.addEventListener("beforeunload", pauseConnection);
window.addEventListener("pageshow", (event) => {
  if (!event.persisted) return;
  pageLifecyclePaused = false;
  hiddenAt = null;
  resumeConnection(false);
});

resizeInput();
positionJumpButton();
updateComposer();
renderStatus();
const layoutResizeObserver = new ResizeObserver(() => {
  positionJumpButton();
  updateJumpLatestButton();
  scheduleFollowLatest();
});
function observeChatLayout() {
  layoutResizeObserver.observe(composerElement);
  layoutResizeObserver.observe(messagesElement);
  layoutResizeObserver.observe(scroller);
}
observeChatLayout();
void boot();
