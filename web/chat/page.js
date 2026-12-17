import { mountExplorer } from "./explorer.js";
import { mountTranscript } from "./transcript.js";
import { createSendCoordinator } from "./send.js";
import { mountAnnotationDraft } from "./annotations.js";
import { mountAttachmentUi } from "./attachments.js";
import { mountComposerDraft } from "./composer.js";
import { mountComposerControls } from "./composer-controls.js";

function initializeContinuationDraft(window, { api, status, hasDraft, onComplete }) {
  const { document } = window;
  const input = document.getElementById("chat-input");
  const form = document.getElementById("chat-form");
  const listeners = new window.AbortController();
  const endpoint = "/api/continuation/draft";
  const deadline = Date.now() + 90_000;
  let edited = false, installed = false, stopped = false, timer;
  const onEdit = () => { edited = true; };
  for (const event of ["beforeinput", "input", "compositionstart", "paste", "drop", "submit", "change"]) {
    form.addEventListener(event, onEdit, { capture: true, signal: listeners.signal });
  }
  document.getElementById("chat-attach").addEventListener("click", onEdit, { signal: listeners.signal });
  window.addEventListener("pagehide", stop, { once: true, signal: listeners.signal });

  function stop() {
    stopped = true;
    listeners.abort();
    window.clearTimeout(timer);
  }
  function retry() {
    if (Date.now() < deadline) timer = window.setTimeout(readOrAcknowledge, 1000);
    else {
      stop();
      status("The continuation could not be confirmed. Check the source chat before retrying.", true);
    }
  }
  async function readOrAcknowledge() {
    try {
      const result = await api(endpoint, installed ? {} : undefined);
      if (stopped) return;
      if (result.state === "pending") return retry();
      if (!installed && result.state === "draft" && typeof result.text === "string" && result.text.trim()) {
        if (edited || input.value || hasDraft() || input.readOnly) {
          stop();
          status("The handoff was not inserted because the composer is already in use. Return to the source to retry.", true);
          return;
        }
        input.value = result.text;
        input.dispatchEvent(new window.Event("input", { bubbles: true }));
        installed = true;
        return void readOrAcknowledge();
      }
      stop();
      if (result.state === "complete") onComplete();
      else if (result.state !== "unavailable") status(result.error || "The continuation expired or was cancelled. No handoff link was saved.", true);
    } catch (error) {
      if (stopped) return;
      // The destination listener also reports an ambiguous source-bridge failure
      // as 400. After installation, reconcile the same ACK, never fetch the text again.
      if (!error.status || error.status >= 500 || (installed && error.status === 400)) return retry();
      stop();
      status("Could not confirm the handoff. Check the source chat before retrying.", true);
    }
  }
  void readOrAcknowledge();
}

function mountPanelResizers(window) {
  const { document } = window;
  const min = 220;
  // At desktop widths, leave at least 40% of the window for the middle column.
  const max = () => Math.max(min, Math.min(600, Math.floor(window.innerWidth * 0.3)));
  const clamp = (width) => Math.max(min, Math.min(max(), Math.round(width)));
  for (const [id, direction, defaultWidth] of [
    ["chat-tools", 1, () => 340],
    ["chat-explorer", -1, () => Math.min(280, window.innerWidth * 0.22)],
  ]) {
    const handle = document.getElementById(`${id}-resize`);
    const key = `pi-chat:${id}-width`;
    let preferred;
    let drag;
    try { preferred = Number(window.localStorage.getItem(key)) || undefined; } catch { /* Resizing still works. */ }
    const currentWidth = () => clamp(preferred ?? defaultWidth());
    function update() {
      const width = currentWidth();
      document.body.style.setProperty(`--${id}-size`, `${width}px`);
      handle.setAttribute("aria-valuemin", String(min));
      handle.setAttribute("aria-valuemax", String(max()));
      handle.setAttribute("aria-valuenow", String(width));
    }
    function save() {
      try { window.localStorage.setItem(key, String(preferred)); } catch { /* Persistence is optional. */ }
    }
    function resize(width) {
      const next = clamp(width);
      if (next === currentWidth()) return false;
      preferred = next;
      update();
      return true;
    }
    handle.addEventListener("pointerdown", (event) => {
      if (drag || event.button !== 0) return;
      event.preventDefault();
      handle.focus({ preventScroll: true });
      handle.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, x: event.clientX, width: currentWidth(), changed: false };
    });
    handle.addEventListener("pointermove", (event) => {
      if (drag?.id !== event.pointerId) return;
      drag.changed = resize(drag.width + (event.clientX - drag.x) * direction) || drag.changed;
    });
    function finishDrag(event) {
      if (drag?.id !== event.pointerId) return;
      if (drag.changed) save();
      drag = undefined;
    }
    for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) handle.addEventListener(event, finishDrag);
    handle.addEventListener("keydown", (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const offsets = { ArrowLeft: -16, ArrowRight: 16 };
      let width;
      if (event.key === "Home") width = min;
      else if (event.key === "End") width = max();
      else if (Object.hasOwn(offsets, event.key)) width = currentWidth() + offsets[event.key] * direction;
      else return;
      event.preventDefault();
      if (resize(width)) save();
    });
    window.addEventListener("resize", update);
    update();
  }
}

export async function mountChatPage(window, { token, tooltipFactory, loadNotes = () => import("./notes.js") }) {
  const { document, crypto } = window;
  const $ = (id) => document.getElementById(id);
  const { navigator } = window;
  const isMac = /^mac/i.test(navigator.userAgentData?.platform || navigator.platform);
  const shortcutModifier = isMac ? "Option" : "Ctrl";
  const chatToolsToggle = $("chat-tools-toggle");
  const sessionTitlePill = $("session-title-pill");
  const chatHeading = sessionTitlePill.parentElement;
  const sessionTitleText = $("session-title-text");
  const sessionTitleStatus = $("session-title-status");
  const renameSessionDialog = $("rename-session-dialog");
  const renameSessionInput = $("rename-session-input");
  const saveSessionName = $("save-session-name");
  const branchDialog = $("branch-chat-dialog");
  const branchName = $("branch-chat-name");
  let creatingSubchat = false;
  const branchStatus = $("branch-chat-status");
  const subchatOrigin = $("subchat-origin");
  const parentButton = $("subchat-parent");
  let branchReplyId;
  let originReplyId;
  let cursor = null;
  let notes;
  let team;
  let helpers;
  let sideChat;
  const appTitle = "Pi Chat";
  let liveTitle = appTitle;
  let chatTitleStatus = "⚪";
  let liveSessionName;
  let busy = false;
  let stoppableRequestId;
  let failed = false;
  let connected = true;
  let refreshLive = () => {};
  const sender = createSendCoordinator({
    submit: (body) => api("/api/chat", body),
    requestId: () => crypto.randomUUID(),
    isAvailable: () => isViewingLive() && !composerControls.changing && connected,
    isBusy: () => busy,
    onChange: refreshChatUi,
    onAccepted(result) {
      busy = true; // The next fresh poll reconciles this with Pi, even for a very fast reply.
      stoppableRequestId = result?.stoppableRequestId;
      refreshLive();
    },
    status,
  });

  function status(message, error = false) {
    $("status").textContent = message;
    $("status").classList.toggle("error", error);
  }

  function updateLiveDocumentTitle() {
    // Keep the session name first: the tab strip can hide prefixes shared by multiple chats.
    document.title = `${liveTitle} · ${chatTitleStatus}`;
  }

  function updateSessionTitle(name) {
    liveSessionName = typeof name === "string" && name.trim() ? name.trim() : undefined;
    liveTitle = liveSessionName || appTitle;
    sessionTitleText.textContent = liveSessionName || "Untitled chat";
    sessionTitleText.setAttribute("aria-label", `Rename ${sessionTitleText.textContent}`);
    setTooltip(sessionTitleText, `${sessionTitleText.textContent}\nClick to rename`);
    if (!explorer.isSaved()) updateLiveDocumentTitle();
    explorer.setLiveSessionName(liveSessionName);
  }

  async function api(path, body, { keepalive = false } = {}) {
    const res = await window.fetch(path, {
      method: body === undefined ? "GET" : "POST",
      keepalive,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      // The document's no-referrer policy can make a same-origin POST's Origin opaque.
      ...(body === undefined ? {} : { body: JSON.stringify(body), referrerPolicy: "same-origin" }),
    });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.error || "Could not connect to Pi."), { status: res.status });
    return data;
  }

  function refreshChatUi() {
    updateChatState();
    updateControls();
  }

  function updateControls() {
    composer.updateControls();
    annotations.updateControls();
    composerControls.updateControls();
    sideChat?.syncView();
  }

  chatToolsToggle.addEventListener("click", () => {
    const expanded = chatToolsToggle.getAttribute("aria-expanded") === "true";
    document.querySelector("main").classList.toggle("chat-tools-collapsed", expanded);
    chatToolsToggle.setAttribute("aria-expanded", String(!expanded));
    const label = `${expanded ? "Expand" : "Collapse"} notes and annotations`;
    chatToolsToggle.setAttribute("aria-label", label);
    setShortcutTooltip(chatToolsToggle, "2");
  });

  const chatStates = {
    working: { label: "Working", icon: "🏗️", color: "#dc4141", detail: "Pi is working…" },
    ready: { label: "Ready", icon: "✓", color: "#2f9b69", detail: "Pi is ready for the next task." },
    stopped: { label: "Stopped", icon: "🚫", color: "#d99b25", detail: "Pi stopped. Check the terminal for details." },
    disconnected: { label: "Offline", icon: "🔌", color: "#858b91", detail: "Disconnected. If it persists, run /chat again in Pi." },
  };

  let faviconLogo;
  async function loadFaviconLogo() {
    try {
      const response = await window.fetch("/logo.png");
      if (!response.ok) return;
      const bytes = new Uint8Array(await response.arrayBuffer());
      faviconLogo = `data:image/png;base64,${window.btoa(String.fromCharCode(...bytes))}`;
    } catch { /* Fall back to the static favicon if the logo cannot be loaded. */ }
  }

  function updateFaviconStatus(color) {
    if (!faviconLogo) return;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><image href="${faviconLogo}" width="32" height="32"/><circle cx="22" cy="22" r="10" fill="#242424"/><circle cx="22" cy="22" r="8" fill="${color}" stroke="white" stroke-width="2"/></svg>`;
    const favicon = $("app-favicon");
    favicon.type = "image/svg+xml";
    favicon.href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }

  function updateChatState() {
    const state = !connected ? "disconnected" : sender.sending || busy || composerControls.compacting ? "working" : failed ? "stopped" : "ready";
    const indicator = $("chat-state");
    if (indicator.dataset.state === state) return;
    indicator.dataset.state = state;
    const { label, icon, color, detail } = chatStates[state];
    setTooltip(indicator, detail);
    indicator.querySelector(".chat-state-label").textContent = detail;
    sessionTitleStatus.textContent = label;
    sessionTitleStatus.style.setProperty("--title-status-color", color);
    chatTitleStatus = `${icon} ${label}`;
    updateFaviconStatus(color);
    if (!explorer.isSaved()) updateLiveDocumentTitle();
  }

  // An older running Pi server may serve this file without the shared prefix.
  const { set: setTooltip, hide: hideMessagePreview } = tooltipFactory
    ? tooltipFactory({ sideTargets: "#chat-explorer" })
    : { set: (target, text) => { target.title = text; }, hide: () => {} };

  function setShortcutTooltip(button, key) {
    setTooltip(button, `${button.getAttribute("aria-label")} (${shortcutModifier}+Shift+${key})`);
  }

  function updateSubchatOriginVisibility() {
    subchatOrigin.hidden = !originReplyId || explorer.isSaved();
  }

  function updateChat(data) {
    if (data.mode !== "chat" || !Array.isArray(data.messages)) throw new Error("Chat data is unavailable. Reopen from Pi.");
    const sessionName = data.sessionName?.trim();
    updateSessionTitle(sessionName);
    composer.setSkills(data.skills);
    if (data.subchatOrigin) {
      originReplyId = data.subchatOrigin.replyId;
      const { parentName } = data.subchatOrigin;
      $("subchat-parent-name").textContent = parentName;
      setTooltip(parentButton, `Open parent chat: ${parentName}`);
      updateSubchatOriginVisibility();
    }
    transcript.appendLive(data.messages, { initial: !cursor, branchReplyId: data.subchatOrigin?.replyId });
    cursor = data.cursor;
    busy = data.busy;
    stoppableRequestId = data.stoppableRequestId;
    if (!busy) composer.forgetSentDraft();
    failed = data.failed;
    connected = true;
    composerControls.updateContext(data.contextUsage, data.canCompact === true);
    refreshChatUi();
  }

  const focusTerminalButton = $("focus-terminal");
  focusTerminalButton.addEventListener("click", async () => {
    hideMessagePreview();
    focusTerminalButton.disabled = true;
    status("Switching to Terminal…");
    try {
      await api("/api/session/focus-terminal", {});
      status("");
    } catch (error) {
      status(error.status === 404 ? "Switch to Terminal needs the updated Pi extension. Run /reload, then reopen /chat." : error.message, true);
    } finally {
      focusTerminalButton.disabled = false;
    }
  });
  sessionTitleText.addEventListener("click", () => {
    if (explorer.isSaved()) return;
    hideMessagePreview();
    renameSessionInput.value = liveSessionName ?? "";
    $("rename-session-status").textContent = "";
    $("rename-session-status").classList.remove("error");
    renameSessionDialog.showModal();
    renameSessionInput.focus();
    renameSessionInput.select();
  });
  $("cancel-rename-session").addEventListener("click", () => renameSessionDialog.close());
  $("rename-session-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = renameSessionInput.value.trim();
    if (!name || name.length > 100) return;
    saveSessionName.disabled = true;
    try {
      const result = await api("/api/session/name", { name });
      updateSessionTitle(result.sessionName);
      renameSessionDialog.close();
      status("Chat renamed.");
    } catch (error) {
      const message = [404, 501].includes(error.status)
        ? "Renaming needs the updated Pi extension. Finish unsent drafts, run /reload, then reopen /chat."
        : error.message || "Could not rename this chat.";
      $("rename-session-status").textContent = message;
      $("rename-session-status").classList.add("error");
      status(message, true);
    } finally {
      saveSessionName.disabled = false;
    }
  });

  function openBranchDialog(replyId) {
    if (!connected) return status("Reopen /chat in Pi before branching.", true);
    hideMessagePreview();
    annotations.hideSelectionAction();
    branchReplyId = replyId;
    branchName.value = "";
    branchStatus.textContent = "";
    branchDialog.showModal();
    branchName.focus();
  }
  branchDialog.addEventListener("cancel", (event) => {
    if (creatingSubchat) event.preventDefault();
  });
  $("branch-chat-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = branchName.value.trim();
    if (creatingSubchat || !branchReplyId || !name || name.length > 100) return;
    creatingSubchat = true;
    branchStatus.classList.remove("error");
    branchStatus.textContent = "Creating subchat…";
    try {
      const result = await api("/api/session/branch", { replyId: branchReplyId, name });
      branchDialog.close();
      status(result.message || "Pi is opening the subchat in a new tab.");
      if (result.command) explorer.showResumeCommand(result.command);
      void explorer.refreshSessions();
    } catch (error) {
      branchStatus.textContent = error.message || "Could not create the subchat.";
      branchStatus.classList.add("error");
    } finally {
      creatingSubchat = false;
    }
  });
  parentButton.addEventListener("click", async () => {
    hideMessagePreview();
    parentButton.disabled = true;
    try { await explorer.showParent(originReplyId); }
    finally { parentButton.disabled = false; }
  });

  function openDashboardFrom(dashboardButton, report = status) {
    dashboardButton.addEventListener("click", async () => {
      hideMessagePreview();
      dashboardButton.disabled = true;
      try {
        await api("/api/dashboard/open", {});
      } catch (error) {
        report(error.status === 404 ? "The dashboard button needs the updated Pi extension. Run /reload, then reopen /chat." : error.message, true);
      } finally {
        dashboardButton.disabled = false;
      }
    });
  }
  openDashboardFrom($("open-dashboard"));
  openDashboardFrom($("explorer-dashboard"), (message) => { $("explorer-status").textContent = message; });
  const isViewingLive = () => !explorer.isSaved() && !team?.viewingTeam();
  const attachmentUi = mountAttachmentUi(window, setTooltip);
  const composer = mountComposerDraft(window, {
    sender, attachmentUi, status, setTooltip, isViewingLive,
    canStopReply: (id) => connected && isViewingLive() && busy && id === stoppableRequestId,
    stopReply: (requestId) => api("/api/chat/stop", { requestId }),
    openModelControl: (command) => composerControls.openModelControl(command),
  });
  const composerControls = mountComposerControls(window, {
    api, status, setTooltip, isViewingLive,
    isBusy: () => busy || sender.sending,
    isConnected: () => connected,
    onActionChange: refreshChatUi,
  });
  const annotations = mountAnnotationDraft(window, {
    sender, attachmentUi, status, setTooltip, isViewingLive,
    canAskSide: (anchor) => sideChat?.canAsk(anchor),
    askSide: (anchor) => sideChat?.ask(anchor),
    renderMarkdown: (markdown) => api("/api/markdown", { markdown }),
    addToNote(fragment) {
      if (chatToolsToggle.getAttribute("aria-expanded") === "false") chatToolsToggle.click();
      notes?.append?.(fragment);
    },
  });
  const transcript = mountTranscript(window, {
    fetchImage: (query) => window.fetch(`/api/image?${query}`, { headers: { Authorization: `Bearer ${token}` } }),
    isViewingLive, isCommentOpen: () => annotations.isDialogOpen() || branchDialog.open,
    onLiveReply: (passage) => sideChat?.registerReply(passage),
    showImagePreview: attachmentUi.showImagePreview, onBranchReply: openBranchDialog, setTooltip, status,
  });
  const explorer = mountExplorer(window, {
    api, status, setTooltip, hideMessagePreview,
    isConnected: () => connected,
    transcript,
    onViewChange() {
      team?.setSavedView(explorer.isSaved());
      placeChatHeading();
      updateSubchatOriginVisibility();
      annotations.hideSelectionAction();
      updateControls();
    },
    onBackToLive() {
      updateLiveDocumentTitle();
      composer.focus();
    },
  });

  function placeChatHeading() {
    const controls = $("conversation-controls");
    if (!explorer.isSaved()) {
      // Keep live controls together in the transcript's dedicated middle grid row.
      controls.hidden = false;
      if (chatHeading.parentElement !== controls) controls.prepend(chatHeading);
      return;
    }
    // Saved sessions retain the prior toolbar destination and never show live helpers.
    controls.hidden = true;
    const rail = $("chat-rail");
    if (rail.previousElementSibling === chatHeading) return;
    const focused = document.activeElement;
    rail.before(chatHeading);
    if (chatHeading.contains(focused)) focused.focus({ preventScroll: true });
  }

  function startChat(data, mountChatNotes) {
    // Older servers silently ignore the new attachments field on messages with a caption.
    if (data.protocol !== 2) throw new Error("Pi's chat server is outdated. Run /reload, then /chat in Pi.");
    document.body.classList.add("chat-page");
    mountPanelResizers(window);
    placeChatHeading();
    sessionTitlePill.hidden = false;
    const shortcuts = new Map([
      ["Digit1", focusTerminalButton],
      ["Digit2", chatToolsToggle],
      ["Digit3", $("explorer-toggle")],
      ["KeyA", $("team-view-toggle")],
    ]);
    for (const [code, button] of shortcuts) {
      const key = code.slice(-1);
      button.setAttribute("aria-keyshortcuts", `${isMac ? "Alt" : "Control"}+Shift+${key}`);
      setShortcutTooltip(button, key);
    }
    document.addEventListener("keydown", (event) => {
      const hasModifier = isMac ? event.altKey && !event.ctrlKey : event.ctrlKey && !event.altKey;
      if (event.defaultPrevented || event.isComposing || !event.shiftKey || event.metaKey || !hasModifier) return;
      const button = shortcuts.get(event.code);
      if (!button || button.hidden || button.disabled || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      if (event.repeat) return;
      if (button.getAttribute("aria-expanded") === "true" && $(button.getAttribute("aria-controls"))?.contains(document.activeElement)) {
        button.focus();
      }
      button.click();
    });
    notes = mountChatNotes?.(window, { sessionId: data.sessionId, api, setTooltip, attachmentUi });
    if (!notes) {
      // A listener started before this asset was added may still serve the entry script from disk.
      const note = $("chat-note");
      note.querySelector(".chat-note-actions").hidden = $("chat-note-box").hidden = true;
      $("chat-note-status").textContent = "Markdown notes could not load. Run /reload in Pi, then reopen /chat.";
      note.hidden = false;
    }
    $("page-intro").hidden = true;
    $("chat-status-actions").prepend($("status"));
    $("conversation").setAttribute("aria-label", "Conversation");
    $("conversation-label").hidden = true;
    for (const id of ["chat-rail", "turns", "chat-form", "chat-state"]) $(id).hidden = false;
    annotations.start(data.annotationImages === true, typeof notes?.append === "function" && Boolean(data.sessionId));
    let connectionStopped = false;
    let connectionController;
    let connectionRetry;
    async function holdBrowserConnection() {
      while (!connectionStopped) {
        connectionController = new window.AbortController();
        try {
          const response = await window.fetch("/api/connection", {
            headers: { Authorization: `Bearer ${token}` }, signal: connectionController.signal,
          });
          const reader = response.ok && response.body?.getReader?.();
          if (!reader) return; // Older listeners do not support connection tracking.
          while (!connectionStopped) {
            const { done } = await reader.read();
            if (done) break;
          }
        } catch { /* Reconnect while the page remains open; socket close marks it offline. */ }
        if (!connectionStopped) await new Promise((resolve) => {
          connectionRetry = window.setTimeout(resolve, 1000);
        });
      }
    }
    void holdBrowserConnection();
    window.addEventListener("pagehide", () => {
      stopPolling();
      connectionStopped = true;
      window.clearTimeout(connectionRetry);
      connectionController?.abort();
      // Note persistence is best-effort; the open connection independently signals tab closure.
      const markdown = notes?.markdownForClose();
      const body = markdown === undefined ? {} : { markdown };
      void api("/api/close", body, { keepalive: true }).catch(() => {});
    }, { once: true });
    updateChat(data);
    status("");
    if (data.continuationDraft === true) initializeContinuationDraft(window, {
      api, status, hasDraft: composer.hasDraft, onComplete: explorer.refreshSessions,
    });
    const hasHelpers = Number.isInteger(data.helpersRevision);
    if (hasHelpers) void import("./helpers.js").then(({ mountHelpers }) => {
      helpers = mountHelpers(window, { api, onAvailable: () => team?.showHelpers() });
    }).catch(() => {});
    if (data.team === true || hasHelpers) void import("./team.js").then(({ mountAgentTeam }) => {
      team = mountAgentTeam(window, {
        api, hasTeam: data.team === true, viewShortcut: `${shortcutModifier}+Shift+A`, setTooltip, status, focusMain: composer.focus,
        onViewChange() {
          annotations.hideSelectionAction();
          updateControls();
        },
        onPanelChange() {
          annotations.hideSelectionAction();
          sideChat?.syncView();
        },
      });
      team.setSavedView(explorer.isSaved());
      if (!$("helpers-monitor").hidden) team.showHelpers();
      void team.refresh();
    }).catch(() => {}); // Older listeners don't serve the optional team assets.
    let teamActive = data.teamPolling?.active;
    let timer, polling = false, refreshPending = false, stopped = false;
    const delay = () => document.visibilityState === "hidden" ? 60_000 : !connected ? 3000 :
      (busy || sender.sending || composerControls.compacting || teamActive) ? 1000 : 5000;
    function schedule(ms) {
      if (stopped) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(poll, ms);
    }
    function visibilityChanged() {
      if (document.visibilityState === "visible") refreshLive();
      else if (!polling) schedule(delay());
    }
    function stopPolling() {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibilityChanged);
    }
    refreshLive = () => {
      if (polling) refreshPending = true;
      else schedule(0);
    };
    document.addEventListener("visibilitychange", visibilityChanged);
    async function poll() {
      polling = true;
      try {
        const wasConnected = connected;
        const sendsAtPollStart = sender.accepted;
        const data = await api(cursor === null ? "/api/response" : `/api/response?after=${encodeURIComponent(cursor)}`);
        if (stopped) return;
        // A poll started before send acknowledgement may still report the previous idle state.
        if (sendsAtPollStart === sender.accepted) updateChat(data);
        if (!wasConnected) explorer.refreshConnection();
        explorer.pollActivity();
        teamActive = data.teamPolling?.active;
        team?.refreshIfChanged(data.teamPolling?.revision);
        if (Number.isInteger(data.helpersRevision)) void helpers?.refresh(data.helpersRevision);
      } catch (error) {
        if (stopped) return;
        const wasConnected = connected;
        connected = false;
        composerControls.updateContext();
        if (wasConnected) explorer.refreshConnection();
        refreshChatUi();
        if ([401, 410].includes(error.status)) stopPolling();
      } finally {
        polling = false;
        const next = refreshPending ? 0 : delay();
        refreshPending = false;
        schedule(next);
      }
    }
    schedule(delay());
  }

  window.addEventListener("beforeunload", (event) => {
    if (composer.hasDraft() || annotations.hasDraft() || notes?.hasPendingAttachments() || sideChat?.hasDraft()) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
  try {
    const [data, notes] = await Promise.all([api("/api/response"), loadNotes().catch(() => undefined), loadFaviconLogo()]);
    if (data.mode !== "chat") throw new Error("Pi's chat server is outdated. Run /reload, then /chat in Pi.");
    if (data.sideChat === true && data.protocol === 2) {
      const { mountSideChat } = await import("./side-chat.js");
      sideChat = mountSideChat(window, { api, isViewingLive: () => isViewingLive() && $("team-panel").hidden });
    }
    startChat(data, notes?.mountChatNotes);
  } catch (error) {
    status(error.message || "Could not load response.", true);
  }
}
