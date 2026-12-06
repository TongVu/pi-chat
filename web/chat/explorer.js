// Status values are projected by the same server-side rules as Dashboard.
const chatLabels = new Map(Object.entries({
  ready: "Ready to chat", working: "In progress", saved: "Saved", disconnected: "Disconnected",
  error: "Error", connected: "Connected · status unavailable", unavailable: "Status unavailable",
}));
const teamLabels = new Map(Object.entries({ blocked: "Teams · Blocked", working: "Teams · Working", "review-ready": "Teams · Review ready" }));
const browserStatuses = new Set(["ready", "working", "error", "connected"]);

function mountContinuation(window, { api, trigger, getLiveId, onComplete }) {
  const $ = (id) => window.document.getElementById(id);
  const dialog = $("continuation-dialog");
  const field = $("continuation-text");
  const directory = $("continuation-directory");
  const submit = $("continuation-submit");
  const retry = $("continuation-verify");
  const cancel = $("continuation-cancel");
  const status = $("continuation-status");
  const endpoint = "/api/continuation";
  let id, context, attempt, timer, requesting = false, unresolved;
  const query = () => `${endpoint}?${new window.URLSearchParams({ id })}`;

  function update() {
    field.readOnly = Boolean(attempt);
    retry.hidden = Boolean(context || attempt);
    retry.disabled = requesting;
    submit.textContent = unresolved === "start" ? "Check launch" : attempt ? "Check status" : "Create fresh chat";
    submit.disabled = requesting || (attempt ? !unresolved || unresolved === "cancel" : !context || !field.value.trim());
    cancel.disabled = requesting && Boolean(attempt);
    cancel.textContent = unresolved === "cancel" ? "Retry cancellation" : "Cancel";
  }

  async function verify() {
    requesting = true;
    context = undefined;
    directory.textContent = "Verifying Main checkout…";
    status.textContent = "";
    update();
    try {
      const { directory: verifiedDirectory, projectKey } = await api(query());
      if (!verifiedDirectory || !projectKey) throw new Error("Pi did not verify a Main directory. Reopen /chat in Main and retry.");
      context = { directory: verifiedDirectory, projectKey };
      directory.textContent = verifiedDirectory;
    } catch (error) {
      directory.textContent = "Main checkout not verified.";
      status.textContent = error.status === 404 ? "Reopen this chat from an updated Pi extension and try again."
        : error.message || "Could not verify Main. Reopen /chat from the main project checkout and retry.";
    } finally {
      requesting = false;
      update();
    }
  }

  async function action(kind) {
    if (requesting || !attempt) return;
    window.clearTimeout(timer);
    requesting = true;
    unresolved = undefined;
    status.textContent = kind === "cancel" ? "Cancelling…" : "Waiting for the fresh chat to open and initialize its draft…";
    update();
    try {
      const key = { id, attemptId: attempt.attemptId };
      const result = await api(endpoint, kind === "start" ? { action: kind, ...key, ...attempt.confirmed } : { action: kind, ...key });
      if (result.state === "pending") {
        timer = window.setTimeout(() => void action("status"), 1000);
      } else {
        attempt = undefined;
        context = undefined;
        if (result.state === "complete") {
          field.value = "";
          dialog.close();
          onComplete();
        } else if (result.state === "cancelled") {
          dialog.close();
        } else {
          directory.textContent = "Verify Main again before retrying.";
          status.textContent = result.error || "The fresh chat did not confirm its draft. Check Terminal before retrying.";
        }
      }
    } catch (error) {
      if (kind === "start" && error.status >= 400 && error.status < 500) {
        // Server explicitly rejected this request. Network or 5xx failures instead
        // keep the confirmed payload and reconcile using the same attempt ID.
        attempt = undefined;
        context = undefined;
        directory.textContent = "Verify Main again before retrying.";
        status.textContent = error.message || "Pi rejected the launch. Reopen /chat and retry.";
      } else {
        unresolved = kind;
        status.textContent = kind === "cancel" ? "Cancellation was not confirmed. Retry cancellation to check with Pi."
          : "Could not confirm launch status. Check again or cancel; do not start a second chat yet.";
      }
    } finally {
      requesting = false;
      update();
    }
  }

  trigger.addEventListener("click", () => {
    if (requesting) return;
    id = getLiveId();
    if (!id) return;
    dialog.showModal();
    field.focus();
    void verify();
  });
  field.addEventListener("input", update);
  retry.addEventListener("click", () => { field.focus(); void verify(); });
  $("continuation-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    if (attempt) return void action(unresolved);
    if (!field.value.trim() || !context) return;
    if (new window.Blob([field.value]).size > 32 * 1024) {
      status.textContent = "Use handoff text up to 32 KiB.";
      return;
    }
    attempt = { attemptId: window.crypto.randomUUID(), confirmed: { ...context, text: field.value } };
    void action("start");
  });
  function dismiss() {
    if (attempt) void action("cancel");
    else dialog.close();
  }
  cancel.addEventListener("click", dismiss);
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); dismiss(); });
  dialog.addEventListener("close", () => (trigger.closest("[hidden]") || trigger.disabled ? $("explorer-toggle") : trigger).focus());
  window.addEventListener("pagehide", () => window.clearTimeout(timer), { once: true });
}

export function mountExplorer(window, { api, status, setTooltip, hideMessagePreview, isConnected, transcript, onViewChange, onBackToLive }) {
  const { document, navigator, URLSearchParams, ClipboardItem, Blob } = window;
  const $ = (id) => document.getElementById(id);
  const explorer = $("chat-explorer");
  const explorerToggle = $("explorer-toggle");
  const openSavedButton = $("open-saved-chat");
  const continueButton = $("continue-chat");
  const list = $("session-list");
  const panelStatus = $("explorer-status");
  let view, loading, problem = "", nextRefresh = 0;
  let openingSavedChat, savedSessionId, liveSessionName;
  let savedSelection = 0;

  mountContinuation(window, { api, trigger: continueButton, getLiveId: () => !savedSessionId && view?.liveId,
    onComplete() {
      panelStatus.textContent = "Fresh chat opened with an unsent handoff draft.";
      void refreshRelated(true);
    },
  });

  async function copyResumeCommand(id) {
    const command = api(`/api/session/resume?${new URLSearchParams({ id })}`).then((data) => data.command);
    try {
      if (navigator.clipboard?.write && typeof ClipboardItem === "function") {
        // Safari needs the clipboard write itself to start within the click, before the fetch resolves.
        const text = command.then((value) => new Blob([value], { type: "text/plain" }));
        void text.catch(() => {});
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": text })]);
      } else {
        await navigator.clipboard.writeText(await command);
      }
      status("Resume command copied.");
    } catch {
      try { showResumeCommand(await command); }
      catch (error) { status(error.message || "Could not get this session’s resume command.", true); }
    }
  }

  function showResumeCommand(command) {
    const field = $("resume-command");
    field.value = command;
    $("resume-command-dialog").showModal();
    field.focus();
    field.select();
  }

  $("close-resume-command").addEventListener("click", () => $("resume-command-dialog").close());
  function updateSavedLaunchButton() {
    const saved = savedSessionId && view?.current;
    const alreadyOpen = browserStatuses.has(saved?.status);
    const opening = saved && openingSavedChat === saved.id;
    openSavedButton.hidden = !view?.canOpen || !saved?.cwd;
    openSavedButton.disabled = !isConnected() || alreadyOpen || Boolean(opening);
    openSavedButton.textContent = alreadyOpen ? "Open in another tab" : opening ? "Starting Pi…" : "Resume in browser";
  }

  async function cloneChatSession(id, button) {
    if (button.disabled) return;
    button.disabled = true;
    try {
      await api("/api/session/clone", { id });
      status("Cloned chat in a new Pi session.");
    } catch (error) {
      status(error.message || "Could not clone this chat session.", true);
    } finally {
      button.disabled = false;
    }
  }

  async function openSavedInBrowser() {
    const id = savedSessionId;
    if (!id || openSavedButton.hidden || openSavedButton.disabled) return;
    openingSavedChat = id;
    updateSavedLaunchButton();
    try {
      const { attached } = await api("/api/session/open", { id });
      status(attached ? "Opened a tab for the running Pi session." : "Pi is opening the chat in a new tab. Check Terminal if it asks for approval.");
    } catch (error) {
      status(error.name === "TypeError" ? "Could not reach Pi. Reopen /chat from Terminal." : error.message || "Could not open the saved chat.", true);
    } finally {
      if (openingSavedChat === id) openingSavedChat = undefined;
      updateSavedLaunchButton();
      void refreshRelated(true);
    }
  }

  function render() {
    updateSavedLaunchButton();
    continueButton.hidden = Boolean(savedSessionId);
    continueButton.disabled = !isConnected() || !view?.liveId;
    // Keep focus on the same action if a status update rebuilds the rows.
    const focused = document.activeElement;
    const focusKey = list.contains(focused) && focused.dataset.rowAction;
    hideMessagePreview();
    list.replaceChildren();
    if (!view) return;
    const rowFor = (session, direction, current = false) => {
      const { id, cwd, terminalWorking } = session;
      const own = id === view.liveId;
      const state = own && !isConnected() ? "disconnected" : chatLabels.has(session.status) ? session.status : "unavailable";
      const label = chatLabels.get(state) + (state === "disconnected" && terminalWorking ? " · Working in Terminal" : "");
      const name = (own && liveSessionName) || session.name || (own ? "Untitled chat" : "Unavailable chat");
      const row = document.createElement("div");
      row.className = "session-row";
      if (current) {
        row.setAttribute("role", "group");
        row.setAttribute("aria-label", "Viewed chat");
        row.setAttribute("aria-current", "true");
      }
      if (direction) {
        const caption = document.createElement("div");
        caption.className = "related-direction";
        caption.textContent = direction;
        row.append(caption);
      }
      const line = document.createElement("div");
      line.className = "related-line";
      row.append(line);
      const title = document.createElement(current ? "span" : "button");
      title.className = current ? "session-open" : "secondary session-open";
      const text = document.createElement("span");
      text.className = "session-name";
      text.textContent = name;
      title.append(text);
      setTooltip(title, current ? name : `${direction}: ${name}`);
      if (!current) {
        title.type = "button";
        title.dataset.rowAction = `${id}:open`;
        title.setAttribute("aria-label", `${direction}: ${name} (${label})`);
        title.disabled = !own && !session.canRead;
        title.addEventListener("click", () => own ? showLiveChat() : void showSavedChat({ id, cwd, name }));
      }
      const indicator = document.createElement("span");
      indicator.className = `session-indicator ${state}${terminalWorking ? " terminal-working" : ""}`;
      indicator.setAttribute("role", "img");
      indicator.setAttribute("aria-label", label);
      setTooltip(indicator, label);
      line.append(indicator, title);
      function rowAction(className, icon, description, handler) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = `secondary ${className}`;
        button.dataset.rowAction = `${id}:${className}`;
        button.textContent = icon;
        button.setAttribute("aria-label", description);
        setTooltip(button, description);
        button.addEventListener("click", () => handler(button));
        line.append(button);
      }
      if (session.canClone && (own ? isConnected() : browserStatuses.has(state))) {
        rowAction("session-clone", "🧬", `Clone chat session ${name}`, (button) => void cloneChatSession(id, button));
      }
      if (!own && !browserStatuses.has(state) && session.canRead && cwd) {
        rowAction("session-copy", "⧉", `Copy resume command for ${name}`, () => void copyResumeCommand(id));
      }
      const teamLabel = teamLabels.get(session.teamStatus);
      if (teamLabel) {
        const team = document.createElement("span");
        team.className = "related-team-status";
        team.textContent = teamLabel;
        row.append(team);
      }
      return row;
    };
    const { current, continuedFrom, continuedIn, forkParent, forkChildren = [] } = view;
    list.append(rowFor(current, null, true));
    for (const row of continuedFrom) list.append(rowFor(row, "Continued from"));
    for (const row of continuedIn) list.append(rowFor(row, "Continued in"));
    const continued = new Set([...continuedFrom, ...continuedIn].map(({ id }) => id));
    if (forkParent && !continued.has(forkParent.id)) list.append(rowFor(forkParent, "Branched from"));
    for (const child of forkChildren) {
      if (!continued.has(child.id) && child.id !== forkParent?.id) list.append(rowFor(child, "Branched into"));
    }
    if (focusKey) ([...list.querySelectorAll("[data-row-action]")].find((node) => node.dataset.rowAction === focusKey) ?? $("explorer-dashboard")).focus({ preventScroll: true });
  }

  const fetchRelated = (id) => api(`/api/related-chats${id === undefined ? "" : `?${new URLSearchParams({ id })}`}`);

  function refreshRelated(force = false) {
    const selection = savedSelection;
    if (loading?.selection === selection) return loading.promise;
    if (!force && Date.now() < nextRefresh) return;
    const id = savedSessionId;
    nextRefresh = Date.now() + 5000;
    const request = { selection, promise: load() };
    loading = request;
    return request.promise;
    async function load() {
      if (!view) panelStatus.textContent = "Loading related chats…";
      try {
        let next;
        try { next = await fetchRelated(id); }
        catch (error) {
          if (error.name !== "TypeError" || selection !== savedSelection) throw error;
          next = await fetchRelated(id); // Retry a dropped Safari connection once.
        }
        if (selection !== savedSelection) return;
        problem = "";
        if (panelStatus.textContent !== "Fresh chat opened with an unsent handoff draft.") panelStatus.textContent = "";
        if (JSON.stringify(view) !== JSON.stringify(next)) {
          view = next;
          render();
        }
      } catch (error) {
        if (selection !== savedSelection) return;
        problem = error.status === 404 && !id ? "Related chats are unavailable. Run /reload in Pi, then reopen /chat."
          : error.message || "Could not load related chats.";
        if (error.status === 404 && id) {
          view = undefined;
          transcript.clearSaved();
          $("saved-status").textContent = "This saved chat was removed. Return to the live chat.";
          render();
        }
        panelStatus.textContent = problem;
      } finally {
        if (loading?.selection === selection) loading = undefined;
      }
    }
  }

  function setExplorerOpen(open) {
    explorer.hidden = !open;
    explorerToggle.setAttribute("aria-expanded", String(open));
    document.body.classList.toggle("explorer-open", open);
    if (open) {
      $("explorer-dashboard").focus();
      void refreshRelated(true);
    }
  }

  function setSavedView(saved) {
    view = undefined;
    panelStatus.textContent = "";
    $("saved-conversation").hidden = $("saved-title").hidden = !saved;
    for (const id of ["conversation", "chat-rail", "chat-tools", "session-title-text", "focus-terminal", "chat-tools-toggle"]) $(id).hidden = saved;
    if (window.matchMedia?.("(max-width: 760px)").matches) setExplorerOpen(false);
    render();
    onViewChange();
    if (saved || !explorer.hidden) void refreshRelated(true);
  }

  function showLiveChat() {
    savedSelection++;
    savedSessionId = undefined;
    transcript.clearSaved();
    setSavedView(false);
    transcript.restoreLiveScroll();
    onBackToLive();
  }

  async function showSavedChat({ id, name, cwd }, replyId) {
    const selection = ++savedSelection;
    if (!savedSessionId) transcript.rememberLiveScroll();
    savedSessionId = id;
    transcript.clearSaved();
    document.title = name;
    $("saved-title").textContent = name;
    $("saved-directory").textContent = cwd ? `Read-only · ${cwd}` : "Read-only · Unknown directory";
    $("saved-status").textContent = "Loading conversation…";
    setSavedView(true);
    transcript.focusSaved();
    try {
      const { messages } = await api(`/api/session?${new URLSearchParams({ id })}`);
      if (selection !== savedSelection) return;
      const foundReply = transcript.renderSaved(messages, id, replyId);
      $("saved-status").textContent = replyId && !foundReply ? "The original reply is no longer on the parent’s active branch."
        : !messages.length ? "No visible messages in this saved chat."
        : view && !view.canOpen ? "To send a message, resume this chat in Pi from its original directory." : "";
    } catch (error) {
      if (selection === savedSelection) $("saved-status").textContent = error.message || "Could not read this chat.";
    }
  }

  explorerToggle.addEventListener("click", () => setExplorerOpen(explorer.hidden));
  explorer.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    setExplorerOpen(false);
    explorerToggle.focus();
  });
  $("back-to-live").addEventListener("click", showLiveChat);
  openSavedButton.addEventListener("click", () => void openSavedInBrowser());

  return {
    isSaved: () => savedSessionId !== undefined,
    async refreshSessions() {
      // A request started before the fork completed might only see the old list.
      if (loading) await loading.promise;
      if (!explorer.hidden) await refreshRelated(true);
    },
    showResumeCommand,
    async showParent(replyId) {
      await refreshRelated(true);
      const parent = view?.forkParent;
      if (parent?.canRead) await showSavedChat(parent, replyId);
      else status(problem || "The parent chat is not available in the explorer.", true);
    },
    setLiveSessionName(name) {
      if (liveSessionName === name) return;
      liveSessionName = name;
      if (view && !explorer.hidden) render();
    },
    refreshConnection() {
      render();
      if (isConnected() && (!explorer.hidden || savedSessionId)) void refreshRelated(true);
    },
    pollActivity() {
      if (!explorer.hidden || savedSessionId) void refreshRelated();
    },
  };
}
