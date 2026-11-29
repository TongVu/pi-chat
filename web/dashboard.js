const token = location.hash.slice(1);
const chatScope = new URLSearchParams(location.search).get("chatScope") || "";
history.replaceState(null, "", location.pathname + location.search);
const $ = (id) => document.getElementById(id);
// An older running Pi server may serve this file without the shared prefix.
const { set: setTooltip, hide: hideTooltip } = typeof createTooltips === "function"
  ? createTooltips({ sideTargets: ".side" })
  : { set: (target, text) => { target.title = text; }, hide: () => {} };
const filter = $("session-filter");
const stats = $("stats");
const clearStatus = $("clear-status-filter");
const directory = $("directory");
const projectPath = $("project-path");
const projectPathStatus = $("project-path-status");
const codexQuota = quotaBadge();
const codexWeeklyQuota = quotaBadge();
const bookmarkView = document.querySelector('[data-view="bookmarks"]');
const archiveView = $("archive-view");
const createChatButton = $("create-chat");
const focusTerminalButton = $("focus-terminal");
const newChatDialog = $("new-chat-dialog");
const newChatProject = $("new-chat-project");
const newChatProjects = $("new-chat-projects");
const noProjectMatches = $("new-chat-no-projects");
const newChatError = $("new-chat-error");
const submitNewChat = $("submit-new-chat");
const cancelNewChat = $("cancel-new-chat");
const forkLabel = "Fork chat into another directory";
const statuses = {
  working: "In progress",
  ready: "Ready to chat",
  disconnected: "Disconnected",
  error: "Error",
  saved: "Saved",
  connected: "Connected · status unavailable",
};
const petCaptions = {
  working: "Typing",
  ready: "Ready",
  error: "Needs help",
  disconnected: "Asleep",
  "terminal-working": "Working in Terminal",
  saved: "On the shelf",
  connected: "Status unavailable",
};
const disconnectedHint = (terminalWorking) => `${terminalWorking ? "Working" : "Running"} in Terminal · No chat tab connected`;
const actions = {
  focus: "Go to tab",
  "browser-tab": "Go to tab",
  "manual-tab": "Find existing tab",
  reopen: "Reopen chat",
  resume: "Resume chat",
  "manual-resume": "Resume command",
  unavailable: "Unavailable",
};
const priority = ["ready", "error", "working", "connected", "disconnected", "saved"];
const needsAttention = (session) => ["ready", "error"].includes(session.status);
const teamStatusLabels = {
  working: "Teams · Working",
  blocked: "Teams · Blocked",
  "review-ready": "Teams · Review ready",
};
let nextTeamBadgeId = 0;
let sessions = [];
let browserSelect = false;
let projects = [];
let view = "all";
let layout = (() => {
  try { return localStorage.getItem("pi-dashboard-layout") === "compact" ? "compact" : "stage"; }
  catch { return "stage"; }
})();
let project;
let statusFilter;
let lastData;
let refreshInFlight;
let connected = false;
let startingChat = false;
let forkSource;
let chosenProject;
let activeProjectOption;
const pending = new Set();
const savingBookmarks = new Set();
const archiving = new Set();
const stopping = new Set();
const restoring = new Set();

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function dot(state, terminalWorking) {
  const node = el("span", `dot ${state}${terminalWorking ? " terminal-working" : ""}`);
  node.setAttribute("aria-hidden", "true");
  return node;
}

function pill(state, label = statuses[state], terminalWorking) {
  const node = el("span", "pill");
  node.append(dot(state, terminalWorking), label);
  if (state === "disconnected") setTooltip(node, terminalWorking === undefined ? "No chat tab connected" : disconnectedHint(terminalWorking));
  return node;
}

function age(ms) {
  if (!ms) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - ms) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

function projectName(cwd) {
  return cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd || "Unknown project";
}

function teamBadge(status) {
  const label = teamStatusLabels[status];
  return label ? el("span", "team-status", label) : null;
}

function actionButton(session, inSidebar = false) {
  const action = actions[session.action];
  const label = stopping.has(session.id) ? "Stopping…" : pending.has(session.id) ? "Opening…" : action;
  const node = el("button", inSidebar ? "session-link" : "open", inSidebar ? undefined : label);
  node.type = "button";
  node.dataset.id = session.id;
  node.dataset.place = inSidebar ? "side" : "card";
  node.disabled = session.action === "unavailable";
  node.setAttribute("aria-disabled", String(pending.has(session.id) || stopping.has(session.id) || node.disabled));
  const { status, terminalWorking } = session;
  node.setAttribute("aria-label", `${label}: ${session.name} (${statuses[status]}${terminalWorking ? " · Working in Terminal" : ""})`);
  setTooltip(node, status === "disconnected" ? `${session.name} · ${disconnectedHint(terminalWorking)}` : session.name);
  if (inSidebar) {
    node.append(dot(status, terminalWorking));
    const title = el("span", "session-title");
    title.append(el("span", "truncate", session.name));
    const badge = teamBadge(session.teamStatus);
    if (badge) {
      badge.id = `dashboard-team-status-${++nextTeamBadgeId}`;
      node.setAttribute("aria-describedby", badge.id);
      title.append(badge);
    }
    node.append(title);
  }
  return node;
}

function sessionIconButton({ id, name }, place, label, shape, busy) {
  const button = el("button", `${place}-session`);
  button.type = "button";
  button.dataset.id = id;
  button.dataset.place = place;
  button.setAttribute("aria-label", `${label}: ${name}`);
  button.setAttribute("aria-disabled", String(busy));
  setTooltip(button, label);
  const ns = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(ns, "svg");
  for (const [name, value] of Object.entries({ width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": 1.3, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) {
    icon.setAttribute(name, value);
  }
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", shape);
  icon.append(path);
  button.append(icon);
  return button;
}

function sidebarSession(session) {
  const row = el("div", "sidebar-session");
  const timestamp = el("div", "session-age");
  timestamp.append(el("span", "meta", age(session.modified)));
  if (session.canForkDirectory) {
    const button = el("button", "fork-directory");
    button.type = "button";
    button.dataset.id = session.id;
    button.dataset.place = "fork";
    button.setAttribute("aria-label", `${forkLabel}: ${session.name}`);
    button.setAttribute("aria-haspopup", "dialog");
    setTooltip(button, forkLabel);
    button.append($("fork-directory-icon").content.cloneNode(true));
    timestamp.append(button);
  }
  row.append(actionButton(session, true), timestamp);
  if (session.status === "disconnected" && session.stopTarget) {
    row.append(sessionIconButton(session, "stop", "Stop Pi session", "M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM6 6l4 4m0-4-4 4", stopping.has(session.id) || pending.has(session.id)));
  } else if (session.canArchive) {
    row.append(sessionIconButton(session, "archive", "Archive", "M2.5 4h11M6 4V2h4v2M4 4l.7 10h6.6L12 4M7 7v4m2-4v4", archiving.has(session.id)));
  }
  return row;
}

function sidebar(groups) {
  const nodes = [];
  for (const [cwd, items] of groups) {
    const selected = view === "project" && project === cwd;
    const group = el("section", selected ? "project selected" : "project");
    const heading = el("button", "project-heading");
    heading.type = "button";
    heading.dataset.project = cwd;
    setTooltip(heading, cwd);
    if (selected) heading.setAttribute("aria-current", "true");
    heading.append(el("span", "truncate", projectName(cwd)), el("span", "meta", items.length));
    group.append(heading, ...items.map(sidebarSession));
    nodes.push(group);
  }
  $("projects").replaceChildren(...nodes);
  for (const button of document.querySelectorAll("[data-view]")) {
    if (button.dataset.view === view) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  }
}

function renderArchive(archived) {
  if (!archiveView) return;
  archiveView.hidden = archived === undefined;
  const list = $("archived-sessions");
  const empty = $("archive-empty");
  const items = archived ?? [];
  $("archive-count").textContent = archived ? items.length : "";
  empty.hidden = items.length > 0;
  empty.textContent = archived === null ? "Could not load the archive." : "No archived chats yet.";
  const focused = document.activeElement?.dataset;
  list.hidden = items.length === 0;
  list.replaceChildren(...items.map(({ id, name, cwd, archivedAt }) => {
    const item = el("li");
    const details = el("span", "meta");
    const date = new Date(archivedAt);
    const time = el("time", "", date.toLocaleDateString());
    time.dateTime = date.toISOString();
    if (cwd) details.append(`${projectName(cwd)} · `);
    details.append(time);
    item.append(el("span", "", name), details);
    if (id) item.append(sessionIconButton({ id, name }, "restore", "Restore", "M2.5 4v4h4M2.5 8l2-2a5.5 5.5 0 1 1 1 8", restoring.has(id)));
    return item;
  }));
  if (focused?.place === "restore") (restoreButton(focused.id) ?? archiveView.querySelector("summary")).focus({ preventScroll: true });
}

function bookmarkButton(session) {
  const button = el("button", "bookmark");
  button.type = "button";
  button.dataset.id = session.id;
  button.dataset.place = "bookmark";
  button.setAttribute("aria-label", `Bookmark: ${session.name}`);
  button.setAttribute("aria-pressed", String(session.bookmarked));
  button.setAttribute("aria-disabled", String(savingBookmarks.has(session.id)));
  setTooltip(button, session.bookmarked ? "Remove bookmark" : "Add bookmark");
  const ns = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(ns, "svg");
  for (const [name, value] of Object.entries({ width: 16, height: 18, viewBox: "0 0 16 18", fill: "none", stroke: "currentColor", "stroke-width": 1.5, "stroke-linejoin": "round", "aria-hidden": "true" })) {
    icon.setAttribute(name, value);
  }
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "M3 2h10v14l-5-3.5L3 16z");
  icon.append(path);
  button.append(icon);
  return button;
}

function petStage({ status, terminalWorking }) {
  const reaction = status === "disconnected" && terminalWorking ? "terminal-working" : status;
  const stage = $("pet-stage").content.firstElementChild.cloneNode(true);
  stage.dataset.pet = reaction;
  stage.querySelector(".pet-caption").textContent = petCaptions[reaction];
  return stage;
}

function cards(cwd, items, namesById) {
  const section = el("section", "section");
  const grid = el("div", "grid");
  if (view !== "project") section.append(el("h2", "", projectName(cwd)), el("p", "directory", cwd || "No saved directory"));
  for (const session of items) {
    const card = el("article", "card");
    const heading = el("header", "card-heading");
    heading.append(pill(session.status, "", Boolean(session.terminalWorking)));
    const badge = teamBadge(session.teamStatus);
    if (badge) heading.append(badge);
    const title = el("h3", "", session.name);
    setTooltip(title, session.name);
    heading.append(title);
    card.append(heading);
    if (session.dashboardHost) card.append(el("span", "dashboard-host-badge", "Dashboard host"));
    const parent = namesById.get(session.parentId);
    if (parent) {
      const lineage = el("p", "clone-lineage");
      const icon = el("span", "", "⑂");
      icon.setAttribute("aria-hidden", "true");
      lineage.append(icon, ` Cloned from ${parent}`);
      card.append(lineage);
    }
    if (typeof session.bookmarked === "boolean") card.append(bookmarkButton(session));
    const content = el("div", "card-content");
    const copy = el("div", "card-copy");
    if (session.preview) copy.append(el("p", "", session.preview));
    content.append(copy, petStage(session));
    card.append(content);
    const row = el("div", "row");
    const when = el("time", "", session.modified ? `Updated ${age(session.modified)}` : "");
    if (session.modified) {
      when.dateTime = new Date(session.modified).toISOString();
      setTooltip(when, new Date(session.modified).toLocaleString());
    }
    row.append(when);
    if (session.canVerify) {
      const verify = el("button", "verify-agent", "Verify agent");
      verify.type = "button";
      verify.dataset.place = "verify";
      verify.dataset.id = session.id;
      setTooltip(verify, "Open an independent, read-only Sol review of the current worktree in a new chat");
      row.append(verify);
    }
    row.append(actionButton(session));
    card.append(row);
    grid.append(card);
  }
  section.append(grid);
  return section;
}

function setLayout(next) {
  layout = next;
  document.body.dataset.layout = layout;
  $("layout-pet-stage").setAttribute("aria-pressed", String(layout === "stage"));
  $("layout-compact").setAttribute("aria-pressed", String(layout === "compact"));
  try { localStorage.setItem("pi-dashboard-layout", layout); } catch {}
}

function render() {
  hideTooltip();
  const focused = document.activeElement?.dataset;
  const actionProject = ["archive", "stop"].includes(focused?.place) ? document.activeElement.closest(".project")?.querySelector(".project-heading")?.dataset.project : undefined;
  createChatButton.disabled = !projects.length;
  if (view === "project" && !projects.includes(project) && !sessions.some(({ cwd }) => cwd === project)) {
    view = "all";
    statusFilter = undefined;
  }
  const query = filter.value.trim().toLowerCase();
  const matches = sessions.filter(({ name, cwd, bookmarked }) =>
    (view !== "bookmarks" || bookmarked) && (name.toLowerCase().includes(query) || cwd.toLowerCase().includes(query)));
  const groups = new Map();
  for (const session of matches.sort((a, b) => priority.indexOf(a.status) - priority.indexOf(b.status) || b.modified - a.modified)) {
    if (!groups.has(session.cwd)) groups.set(session.cwd, []);
    groups.get(session.cwd).push(session);
  }
  for (const cwd of projects) {
    if (view !== "bookmarks" && !groups.has(cwd) && cwd.toLowerCase().includes(query)) groups.set(cwd, []);
  }
  sidebar(groups);
  $("heading").textContent = view === "project" ? projectName(project)
    : view === "attention" ? "Needs attention" : view === "bookmarks" ? "Bookmarks" : "All sessions";
  const path = view === "project" ? project ?? "" : "";
  directory.hidden = !path;
  $("git-graph-open").hidden = !path;
  if (typeof gitDialog !== "undefined" && gitDialog.open && (!path || gitCwd !== path)) gitDialog.close();
  if (projectPath.textContent !== path) {
    projectPath.textContent = path;
    projectPathStatus.textContent = "";
  }
  // Needs attention filters the cards, not the status overview.
  const scope = view === "project" ? groups.get(project) ?? [] : matches;
  const counts = Object.fromEntries(Object.keys(statuses).map((state) => [state, 0]));
  for (const session of scope) counts[session.status]++;
  const total = `${scope.length} ${scope.length === 1 ? "session" : "sessions"}`;
  const attention = counts.ready + counts.error;
  $("summary").textContent = view === "attention" ? `${attention} of ${total} need attention`
    : `${total} · ${attention} need attention · ${counts.saved} saved`;
  const canFilterStatus = view === "all" || view === "project";
  stats.replaceChildren(...["working", "ready", "disconnected", "error"].map((state) => {
    const stat = el(canFilterStatus ? "button" : "div", "stat");
    if (canFilterStatus) {
      stat.type = "button";
      stat.dataset.statusFilter = state;
      stat.setAttribute("aria-controls", "sessions");
      stat.setAttribute("aria-pressed", String(statusFilter === state));
    }
    stat.append(pill(state, state === "error" ? "Errors" : statuses[state]), el("b", "", counts[state]));
    return stat;
  }));
  clearStatus.hidden = !statusFilter;
  const namesById = new Map(sessions.map(({ id, name }) => [id, name]));
  const visible = [...groups].flatMap(([cwd, items]) => {
    const selected = statusFilter ? items.filter(({ status }) => status === statusFilter)
      : view === "attention" ? items.filter(needsAttention) : items;
    return (view !== "project" || cwd === project) && selected.length ? [cards(cwd, selected, namesById)] : [];
  });
  const empty = statusFilter ? "No sessions match the status filter in the current view."
    : query ? "No sessions match this filter in the current view."
    : view === "attention" ? "No ready or failed chats right now."
    : view === "bookmarks" ? "No bookmarks yet. Use the bookmark button on a session card to add one."
    : projects.length ? "No sessions here yet. Use Create new chat to get started." : "No Pi sessions found.";
  $("sessions").replaceChildren(...(visible.length ? visible : [el("p", "sub", empty)]));
  if (focused?.statusFilter) {
    stats.querySelector(`[data-status-filter="${focused.statusFilter}"]`)?.focus({ preventScroll: true });
  } else if (focused?.id !== undefined || focused?.project !== undefined) {
    const replacement = [...document.querySelectorAll("button[data-id], button[data-project]")].find(({ dataset }) =>
      focused.id !== undefined ? dataset.id === focused.id && dataset.place === focused.place : dataset.project === focused.project);
    const rowLink = focused.place === "stop" ? [...document.querySelectorAll(".session-link")].find(({ dataset }) => dataset.id === focused.id) : undefined;
    const fallback = actionProject === undefined ? undefined : [...document.querySelectorAll(".project-heading")].find(({ dataset }) => dataset.project === actionProject);
    (replacement ?? rowLink ?? fallback ?? (view === "bookmarks" ? bookmarkView : undefined))?.focus({ preventScroll: true });
  }
}

async function api(path, data) {
  const headers = { Authorization: `Bearer ${token}` };
  if (data) headers["Content-Type"] = "application/json";
  // Same-origin POSTs need a non-opaque Origin despite the page's no-referrer policy.
  const response = await fetch(path, data ? { method: "POST", headers, body: JSON.stringify(data), referrerPolicy: "same-origin" } : { headers });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Dashboard request failed.");
  return result;
}

function notice(message, error = false, command = "") {
  $("notice").hidden = false;
  $("notice").dataset.error = String(error);
  $("message").textContent = message;
  $("manual").hidden = !command;
  $("command").value = command;
}

function quotaBadge() {
  const badge = el("span", "codex-quota");
  badge.tabIndex = 0;
  badge.hidden = true;
  return badge;
}

function updateQuotaBadge(badge, label, left, resetsAt, now) {
  const text = Number.isInteger(left) && left >= 0 && left <= 100 ? `${label} · ${left}% left` : "";
  if (badge.textContent !== text) badge.textContent = text;
  badge.hidden = !text;
  let tooltip = "Codex account usage limit";
  if (Number.isSafeInteger(resetsAt) && resetsAt * 1000 > now) {
    const remaining = Math.ceil((resetsAt * 1000 - now) / 60_000);
    const days = Math.floor(remaining / 1440);
    const hours = Math.floor(remaining / 60) % 24;
    const minutes = remaining % 60;
    const duration = [days && `${days}d`, hours && `${hours}h`, minutes && `${minutes}m`].filter(Boolean).join(" ");
    tooltip += `\nResets in ${duration}`;
  }
  setTooltip(badge, tooltip);
}

async function refresh(force = false) {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const result = await api(force ? "/api/dashboard?refresh=1" : "/api/dashboard");
      connected = true;
      const now = Date.now();
      updateQuotaBadge(codexQuota, "5-hour", result.codexQuotaLeft, result.codexQuotaResetsAt, now);
      updateQuotaBadge(codexWeeklyQuota, "Weekly", result.codexWeeklyQuotaLeft, result.codexWeeklyQuotaResetsAt, now);
      const key = JSON.stringify(result) + Math.floor(now / 60_000);
      if (key !== lastData) {
        lastData = key;
        sessions = result.sessions;
        browserSelect = result.browserSelect === true;
        projects = result.projects ?? [...new Set(sessions.map(({ cwd }) => cwd).filter(Boolean))];
        focusTerminalButton.hidden = result.canFocusTerminal !== true;
        bookmarkView.hidden = result.supportsBookmarks !== true;
        renderArchive(result.archived);
        render();
      }
      if (force) notice("Dashboard refreshed.");
    } catch {
      if (connected || !lastData) notice("Could not connect to the dashboard. If Pi was closed or reloaded, run /chat dashboard again.", true);
      connected = false;
      codexQuota.hidden = true;
      codexWeeklyQuota.hidden = true;
      if (!lastData) $("summary").textContent = "Dashboard unavailable";
    }
  })().finally(() => { refreshInFlight = undefined; });
  return refreshInFlight;
}

async function archiveChat(id) {
  if (!sessions.some((session) => session.id === id && session.canArchive) || archiving.has(id)) return;
  archiving.add(id);
  render();
  try {
    const result = await api("/api/session/archive", { id });
    await refreshInFlight;
    await refresh();
    notice(result.message);
  } catch (error) {
    notice(error.message, true);
  } finally {
    archiving.delete(id);
    render();
  }
}

async function stopChat(id) {
  const session = sessions.find((item) => item.id === id);
  if (session?.status !== "disconnected" || !session.stopTarget || pending.has(id) || stopping.has(id)) return;
  if (!window.confirm(`Stop Pi for “${session.name}”? Any work in progress will be interrupted. Saved chat history will stay available.`)) return;
  stopping.add(id);
  render();
  try {
    const result = await api("/api/session/stop", { id, target: session.stopTarget });
    await refreshInFlight;
    await refresh();
    notice(result.message);
  } catch (error) {
    notice(error.message, true);
  } finally {
    stopping.delete(id);
    render();
  }
}

function restoreButton(id) {
  return [...document.querySelectorAll(".restore-session")].find(({ dataset }) => dataset.id === id);
}

async function restoreChat(button) {
  const { id } = button.dataset;
  if (restoring.has(id)) return;
  restoring.add(id);
  button.setAttribute("aria-disabled", "true");
  try {
    const result = await api("/api/session/restore", { id });
    await refreshInFlight;
    await refresh();
    notice(result.message);
  } catch (error) {
    notice(error.message, true);
  } finally {
    restoring.delete(id);
    restoreButton(id)?.setAttribute("aria-disabled", "false");
  }
}

async function toggleBookmark(id) {
  const session = sessions.find((item) => item.id === id);
  if (!session || savingBookmarks.has(id)) return;
  savingBookmarks.add(id);
  render();
  try {
    await api("/api/session/bookmark", { id, bookmarked: !session.bookmarked });
    // A poll already in flight might have read the state before the write.
    await refreshInFlight;
    await refresh();
  } catch (error) {
    notice(error.message, true);
  } finally {
    savingBookmarks.delete(id);
    render();
  }
}

async function focusBrowserTab(tab) {
  // Stable unpacked-extension ID derived from the public key in its manifest.
  const runtime = window.chrome?.runtime;
  const result = runtime?.sendMessage && await new Promise((resolve) => {
    runtime.sendMessage("gknkmicgmlfoodjnfohhgmiglekddeea", { focusTab: tab }, (response) => resolve(runtime.lastError ? undefined : response));
  });
  if (!result) throw new Error("Load Pi Chat Tab Switcher in this Edge or Chrome profile to select an existing chat tab. See docs/ubuntu-edge-kitty.md.");
  if (result !== "focused" && result !== "missing") throw new Error("The browser could not activate the chat tab. Try again.");
  return result;
}

async function openChat(id) {
  const session = sessions.find((item) => item.id === id);
  if (!session || pending.has(id) || stopping.has(id)) return;
  pending.add(id);
  render();
  try {
    const intent = browserSelect ? "select" : ["focus", "manual-tab"].includes(session.action) ? "focus" : "open";
    let result = await api("/api/open", { id, intent });
    if (result.focusTab && await focusBrowserTab(result.focusTab) === "missing") {
      // A closing chat may still be disconnecting. Recheck its owner before launching anything.
      result = await api("/api/open", { id, intent: "select" });
      if (result.focusTab) throw new Error("Pi still reports a connected tab. Use the same browser profile, or run /chat close in its terminal and click again.");
    }
    if (result.command) notice(result.message || "Resume this session manually.", false, result.command);
    else $("notice").hidden = true;
  } catch (error) {
    notice(error.message, true);
  } finally {
    pending.delete(id);
    render();
    await refresh();
  }
}

function highlightProject(option) {
  activeProjectOption?.setAttribute("aria-selected", "false");
  activeProjectOption = option;
  if (option) {
    option.setAttribute("aria-selected", "true");
    newChatProject.setAttribute("aria-activedescendant", option.id);
    option.scrollIntoView?.({ block: "nearest" });
  } else newChatProject.removeAttribute("aria-activedescendant");
}

function hideProjectCompletions() {
  highlightProject(undefined);
  newChatProjects.hidden = noProjectMatches.hidden = true;
  newChatProject.setAttribute("aria-expanded", "false");
}

function showProjectCompletions() {
  const query = chosenProject ? "" : newChatProject.value.trim().toLowerCase();
  const matches = projects.filter((cwd) => cwd.toLowerCase().includes(query))
    .sort((a, b) => projectName(a).localeCompare(projectName(b)) || a.localeCompare(b));
  highlightProject(undefined);
  newChatProjects.replaceChildren(...matches.map((cwd, index) => {
    const option = el("li");
    option.id = `new-chat-option-${index}`;
    option.dataset.cwd = cwd;
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", "false");
    option.append(el("strong", "", projectName(cwd)), el("small", "", cwd));
    return option;
  }));
  newChatProjects.hidden = !matches.length;
  noProjectMatches.hidden = !!matches.length;
  newChatProject.setAttribute("aria-expanded", String(!!matches.length));
}

function chooseProject(cwd) {
  chosenProject = cwd;
  newChatProject.value = cwd ?? "";
  submitNewChat.disabled = !cwd;
  newChatError.textContent = "";
  hideProjectCompletions();
}

function openDirectoryDialog(source) {
  hideTooltip();
  forkSource = source;
  $("new-chat-heading").textContent = source ? forkLabel : "Create new chat";
  const description = $("directory-fork-description");
  description.hidden = !source;
  description.textContent = source ? `“${source.name}” stays in its current directory. The fork starts a new chat with its history.` : "";
  $("new-chat-project-label").textContent = source ? "Choose a project or paste an absolute directory path" : "Which project should the chat be in?";
  noProjectMatches.textContent = source ? "No known projects match this path." : "No projects match your search.";
  submitNewChat.textContent = source ? "Fork chat" : "Create chat";
  chooseProject(!source && view === "project" && projects.includes(project) ? project : undefined);
  newChatDialog.showModal();
  newChatProject.focus();
  if (!chosenProject) showProjectCompletions();
}

createChatButton.addEventListener("click", () => openDirectoryDialog());
newChatProject.addEventListener("input", () => {
  chosenProject = undefined;
  submitNewChat.disabled = !forkSource || !newChatProject.value.trim();
  newChatError.textContent = "";
  showProjectCompletions();
});
newChatProject.addEventListener("click", showProjectCompletions);
newChatProject.addEventListener("blur", hideProjectCompletions);
// Keep focus on the combobox when an option is clicked.
newChatProjects.addEventListener("mousedown", (event) => event.preventDefault());
newChatProjects.addEventListener("click", (event) => {
  const option = event.target.closest('[role="option"]');
  if (option) chooseProject(option.dataset.cwd);
});
newChatProject.addEventListener("keydown", (event) => {
  if (event.isComposing) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    if (newChatProjects.hidden) showProjectCompletions();
    const down = event.key === "ArrowDown";
    const option = activeProjectOption ? (down ? activeProjectOption.nextElementSibling : activeProjectOption.previousElementSibling) ?? activeProjectOption
      : down ? newChatProjects.firstElementChild : newChatProjects.lastElementChild;
    highlightProject(option);
  } else if (event.key === "Enter" && !newChatProjects.hidden) {
    // In fork mode, Enter can submit a pasted path without selecting a fuzzy match.
    const option = activeProjectOption ?? (!forkSource && newChatProjects.childElementCount === 1 ? newChatProjects.firstElementChild : null);
    if (option) {
      event.preventDefault();
      chooseProject(option.dataset.cwd);
    }
  } else if (event.key === "Escape" && (!newChatProjects.hidden || !noProjectMatches.hidden)) {
    event.preventDefault();
    hideProjectCompletions();
  }
});
cancelNewChat.addEventListener("click", () => newChatDialog.close());
newChatDialog.addEventListener("cancel", (event) => { if (startingChat) event.preventDefault(); });
$("new-chat-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const source = forkSource;
  const cwd = newChatProject.value;
  if (!newChatDialog.open || startingChat || !cwd.trim() || (!source && cwd !== chosenProject)) return;
  if (!source && !projects.includes(cwd)) {
    chooseProject(undefined);
    newChatError.textContent = "That project is no longer available. Choose another project.";
    newChatProject.focus();
    showProjectCompletions();
    return;
  }
  hideProjectCompletions();
  startingChat = newChatProject.disabled = submitNewChat.disabled = cancelNewChat.disabled = true;
  submitNewChat.textContent = "Starting…";
  newChatError.textContent = "";
  try {
    const result = source ? await api("/api/session/fork-directory", { id: source.id, cwd }) : await api("/api/session/new", { cwd });
    newChatDialog.close();
    notice(result.message || (source ? "Opening the fork in another directory." : "Open a fresh Pi session in this project."), false, result.command);
    void refresh();
  } catch (error) {
    newChatError.textContent = error.message;
  } finally {
    startingChat = newChatProject.disabled = submitNewChat.disabled = cancelNewChat.disabled = false;
    submitNewChat.textContent = source ? "Fork chat" : "Create chat";
    if (newChatDialog.open) newChatProject.focus();
  }
});

document.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) {
    const open = event.target.closest(".card")?.querySelector("button.open");
    if (open && !open.disabled && !window.getSelection()?.toString()) void openChat(open.dataset.id);
    return;
  }
  const { id, place, project: cwd, view: next, statusFilter: state } = button.dataset;
  if (state) {
    statusFilter = statusFilter === state ? undefined : state;
    render();
  } else if (place === "verify") {
    button.disabled = true;
    void api("/api/session/verify", { id }).then(result => notice(result.message), error => notice(error.message, true)).finally(() => { button.disabled = false; });
  } else if (place === "bookmark") void toggleBookmark(id);
  else if (place === "archive") void archiveChat(id);
  else if (place === "stop") void stopChat(id);
  else if (place === "restore") void restoreChat(button);
  else if (place === "fork") {
    const source = sessions.find((item) => item.id === id && item.canForkDirectory);
    if (source) openDirectoryDialog(source);
  } else if (id !== undefined) void openChat(id);
  else if (cwd !== undefined || next) {
    if (view !== (next || "project") || project !== cwd) statusFilter = undefined;
    view = next || "project";
    project = cwd;
    render();
    $("dashboard-scroll").scrollTop = 0;
  }
});
$("legend").append(...["working", "ready", "disconnected", "error", "saved"].map((state) => pill(state)), codexQuota, codexWeeklyQuota);
filter.addEventListener("input", render);
$("layout-pet-stage").addEventListener("click", () => { setLayout("stage"); render(); });
$("layout-compact").addEventListener("click", () => { setLayout("compact"); render(); });
setLayout(layout);
clearStatus.addEventListener("click", () => {
  stats.querySelector(`[data-status-filter="${statusFilter}"]`)?.focus({ preventScroll: true });
  statusFilter = undefined;
  render();
});
$("refresh").addEventListener("click", () => void refresh(true));
focusTerminalButton.addEventListener("click", async () => {
  if (focusTerminalButton.hidden || focusTerminalButton.disabled) return;
  focusTerminalButton.disabled = true;
  try {
    const result = await api("/api/focus-terminal", {});
    notice(result.message);
  } catch (error) {
    notice(error.message, true);
  } finally {
    focusTerminalButton.disabled = false;
  }
});
$("dismiss").addEventListener("click", () => { $("notice").hidden = true; });
$("copy-project-path").addEventListener("click", async () => {
  const path = projectPath.textContent;
  if (!path) return;
  let message;
  try {
    await navigator.clipboard.writeText(path);
    message = "Path copied.";
  } catch {
    message = "Couldn’t copy. Select the path to copy it manually.";
  }
  if (projectPath.textContent === path) projectPathStatus.textContent = message;
});
$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("command").value);
    $("message").textContent = "Command copied.";
  } catch {
    $("command").select();
    $("message").textContent = "Copy the selected command manually.";
  }
});
document.addEventListener("visibilitychange", () => { if (!document.hidden) void refresh(); });
// Read-only, on-demand Git graph. Every response is scoped to this panel generation.
let gitEpoch = 0, gitSelection = 0, gitCwd = "", gitSnapshot = "", gitView = "", gitBranch = "", gitNext = null;
let gitCommits = [], gitSelectedCommit = null;
const gitDialog = $("git-graph-dialog"), gitHistory = $("git-history"), gitDetail = $("git-detail");
async function gitCall(action, more = {}) { return api("/api/dashboard/git", { cwd: gitCwd, action, ...(chatScope ? { chatScope } : {}), ...more }); }
function gitState(message) { $("git-state").textContent = message; }
function gitError(message = "") { $("git-error").textContent = message; }
function gitText(tag, cls, value) { return el(tag, cls, value ?? ""); }
function gitButton(label, cls = "") { const b = el("button", cls, label); b.type = "button"; return b; }
function resetGitHistory() {
  gitEpoch++; gitSelection++; gitView = ""; gitNext = null; gitCommits = []; gitSelectedCommit = null;
  $("git-more").hidden = true; gitError(""); gitCopyStatus("");
  gitHistory.replaceChildren();
  gitDetail.replaceChildren(gitText("p", "meta", "Select a commit to inspect its changed files."));
}
function clearGitView() { gitCwd = ""; gitSnapshot = ""; resetGitHistory(); }
function gitCopyStatus(message) { $("git-copy-status").textContent = message; }
function filteredGitBranches(records) {
  const query = $("git-branch-search").value.trim().toLocaleLowerCase();
  return records.filter(record => record.name.toLocaleLowerCase().includes(query));
}
function renderGitBranches(records, onSelect) {
  const matching = filteredGitBranches(records), results = $("git-branch-results");
  const groups = [{ kind: "local", label: "Local" }, { kind: "remote", label: "Remote-tracking" }];
  const sections = [];
  for (const group of groups) {
    const matches = matching.filter(record => record.kind === group.kind);
    if (!matches.length) continue;
    const section = el("section", "git-branch-group");
    section.setAttribute("aria-label", group.label);
    section.append(gitText("h3", "git-branch-group-title", group.label));
    const list = el("ul", "git-branch-list");
    for (const record of matches) {
      const row = el("li", "git-branch-result");
      const choice = gitButton(record.name, "git-branch-choice");
      choice.setAttribute("aria-label", record.name);
      choice.addEventListener("click", () => onSelect(record));
      row.append(choice); list.append(row);
    }
    section.append(list); sections.push(section);
  }
  results.replaceChildren(...sections);
  $("git-branch-empty").hidden = matching.length > 0;
  return matching;
}
function isGitSelection(epoch, selection) { return epoch === gitEpoch && selection === gitSelection && gitDialog.open; }
async function loadGitHistory(epoch, continuation = null) {
  gitState("Loading commit history…"); gitError(""); $("git-more").disabled = true;
  try {
    const result = await gitCall("history", { snapshot: gitSnapshot, ...(gitView ? { view: gitView } : { branch: gitBranch }), ...(continuation ? { after: continuation } : {}) });
    if (epoch !== gitEpoch || !gitDialog.open) return;
    gitView = result.view; gitNext = result.next;
    gitCommits.push(...result.commits);
    const commits = gitCommits;
    const commitIds = new Set(commits.map(c => c.id));
    const lanes = [], commitLanes = new Map(), edges = [];
    const vacant = () => { const lane = lanes.indexOf(null); return lane < 0 ? lanes.length : lane; };
    commits.forEach((c, row) => {
      let lane = lanes.findIndex(track => track?.id === c.id);
      if (lane < 0) { lane = vacant(); lanes[lane] = null; }
      commitLanes.set(c.id, lane); lanes[lane] = null;
      // Active lines cross unrelated rows on their own tracks. A first parent
      // inherits the commit's lane when possible; merge parents start new tracks.
      const continuing = lanes.slice();
      c.parents.forEach((parent, parentIndex) => {
        if (!commitIds.has(parent) && !result.hasMore) return;
        let target = lanes.findIndex(track => track?.id === parent);
        if (target < 0) {
          target = parentIndex === 0 ? lane : vacant();
          // Reserve the node's lane for the first parent, not a merge edge.
          if (parentIndex && target === lane) target = lanes.findIndex((track, index) => !track && index !== lane);
          if (target < 0) target = lanes.length;
          lanes[target] = { id: parent, merge: parentIndex > 0 };
        }
        edges.push({ from: lane, to: target, row, merge: parentIndex > 0 });
      });
      continuing.forEach((track, index) => { if (track) edges.push({ from: index, to: index, row, merge: track.merge }); });
    });
    const graphWidth = Math.max(42, lanes.length * 22 + 20);
    const graph = el("div", "git-commit-list"); graph.style.setProperty("--graph-width", `${graphWidth}px`);
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "git-edges"); svg.setAttribute("viewBox", `0 0 ${graphWidth} ${Math.max(1, commits.length) * 54}`); svg.style.height = `${Math.max(1, commits.length) * 54}px`; svg.style.width = `${graphWidth}px`; svg.setAttribute("aria-hidden", "true");
    edges.forEach(({ from, to, row, merge }) => {
      const line = document.createElementNS(svg.namespaceURI, "path");
      const x1 = 12 + from * 22, x2 = 12 + to * 22, y = row * 54 + 27;
      const end = Math.min(y + 54, commits.length * 54 - 2);
      line.setAttribute("d", from === to ? `M${x1} ${y} V${end}` : `M${x1} ${y} C${x1} ${y + 12},${x2} ${y + 10},${x2} ${y + 21} V${end}`);
      line.setAttribute("class", merge ? "git-edge merge" : "git-edge"); svg.append(line);
    });
    graph.append(svg);
    commits.forEach(c => {
      const row = el("div", "git-commit-row"); row.style.setProperty("--lane", String(commitLanes.get(c.id) ?? 0));
      const dot = el("span", "git-node"); dot.setAttribute("aria-hidden", "true");
      const button = gitButton(""); button.className = "git-commit"; button.append(dot, gitText("span", "git-subject", c.subject || "(no subject)"), gitText("code", "", c.shortHash), gitText("span", "meta git-author", c.author)); button.setAttribute("aria-label", `${c.subject || "No subject"}, ${c.shortHash}, ${c.author}`);
      button.setAttribute("aria-pressed", String(gitSelectedCommit === c.id));
      button.addEventListener("click", () => {
        gitHistory.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
        gitSelectedCommit = c.id; button.setAttribute("aria-pressed", "true");
        gitCopyStatus(""); void loadGitFiles(c, gitEpoch, ++gitSelection);
      }); row.append(button); graph.append(row);
    });
    const scrollTop = gitHistory.scrollTop;
    const restoreFocus = gitHistory.contains(document.activeElement) ? [...gitHistory.querySelectorAll(".git-commit")].indexOf(document.activeElement) : -1;
    gitHistory.replaceChildren(graph); gitHistory.scrollTop = scrollTop;
    if (restoreFocus >= 0) graph.querySelectorAll(".git-commit")[restoreFocus]?.focus({ preventScroll: true });
    $("git-more").hidden = !gitNext;
    gitState(commits.length ? `${commits.length} commits loaded${gitNext ? "; more history available" : result.historyLimit && result.hasMore ? "; history display limit reached" : ""}.` : "No commits in this branch.");
  } catch (e) { if (epoch === gitEpoch) { gitState(""); gitError(e.message); } }
  finally { if (epoch === gitEpoch) $("git-more").disabled = false; }
}
async function loadGitFiles(commit, epoch, selection) {
  gitDetail.replaceChildren(gitText("p", "git-state", "Loading committed files…"));
  try {
    const result = await gitCall("files", { snapshot: gitSnapshot, view: gitView, commit: commit.id });
    if (!isGitSelection(epoch, selection)) return;
    gitDetail.replaceChildren(gitText("h3", "git-detail-title", commit.subject || commit.shortHash));
    gitDetail.append(gitText("p", "meta", `${result.comparison === "first-parent" ? "Compared with first parent (merge commit)." : result.comparison === "root" ? "Initial commit (compared with empty tree)." : "Compared with parent."}`));
    const files = el("ul", "git-files");
    for (const file of result.files) {
      const li = el("li", "git-file"); const choose = gitButton(file.path, "git-file-name"); choose.setAttribute("aria-label", `Show diff for ${file.path}`);
      const copy = gitButton("Copy path", "git-copy-path"); copy.setAttribute("aria-label", `Copy path ${file.path}`);
      const status = gitText("span", "meta", file.status);
      choose.addEventListener("click", () => {
        files.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
        choose.setAttribute("aria-pressed", "true"); void loadGitDiff(file, epoch, ++gitSelection);
      });
      choose.setAttribute("aria-pressed", "false");
      choose.title = file.path;
      copy.addEventListener("click", async () => {
        gitCopyStatus("");
        let message;
        try { await navigator.clipboard.writeText(file.path); message = `Copied ${file.path}.`; }
        catch { message = `Couldn’t copy ${file.path}.`; }
        if (epoch === gitEpoch && copy.isConnected) gitCopyStatus(message);
      });
      li.append(choose, status, copy); files.append(li);
    }
    gitDetail.append(files);
    if (result.limited) gitDetail.append(gitText("p", "meta", "File list limit reached; additional changed paths are not shown."));
    if (!result.files.length) gitDetail.append(gitText("p", "meta", "No changed files."));
  } catch (e) { if (isGitSelection(epoch, selection)) gitDetail.replaceChildren(gitText("p", "git-error-inline", e.message)); }
}
async function loadGitDiff(file, epoch, selection) {
  gitDetail.querySelector(".git-diff-panel")?.remove();
  const panel = el("section", "git-diff-panel");
  const box = el("pre", "git-diff", "Loading diff…");
  box.tabIndex = 0; box.setAttribute("aria-label", `Diff for ${file.path}`);
  panel.append(gitText("h4", "git-diff-heading", file.path), box); gitDetail.append(panel);
  try {
    const result = await gitCall("diff", { snapshot: gitSnapshot, file: file.id });
    if (!isGitSelection(epoch, selection)) return;
    if (result.state !== "ready") { box.textContent = result.state === "binary" ? "Binary file; diff is not displayed." : result.state === "metadata-only" ? "This change has metadata but no safe text diff is available." : "Diff is too large to display."; return; }
    box.replaceChildren();
    let oldNo = 0, newNo = 0, oldLeft = 0, newLeft = 0;
    const fragment = document.createDocumentFragment();
    for (const line of result.patch.replace(/\n$/, "").split("\n")) {
      const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (match) {
        oldNo = Number(match[1]); oldLeft = Number(match[2] ?? 1);
        newNo = Number(match[3]); newLeft = Number(match[4] ?? 1);
        fragment.append(gitText("span", "diff-hunk", line)); continue;
      }
      const marker = line[0];
      const oldRow = oldLeft > 0 && (marker === " " || marker === "-");
      const newRow = newLeft > 0 && (marker === " " || marker === "+");
      const type = oldRow && marker === "-" ? "deleted" : newRow && marker === "+" ? "added" : "";
      const row = el("span", `diff-line ${type}`);
      row.append(gitText("span", "diff-ln", oldRow ? String(oldNo++) : ""), gitText("span", "diff-ln", newRow ? String(newNo++) : ""), document.createTextNode(line));
      if (oldRow) oldLeft--; if (newRow) newLeft--;
      fragment.append(row);
    }
    box.append(fragment);
  } catch (e) { if (isGitSelection(epoch, selection)) box.textContent = e.message; }
}
let worktreeRequest = 0;
function showGitSection(worktrees) {
  $("git-view-graph").setAttribute("aria-pressed", String(!worktrees));
  $("git-view-worktrees").setAttribute("aria-pressed", String(worktrees));
  $("git-graph-view").hidden = worktrees;
  $("git-worktrees-view").hidden = !worktrees;
}
async function showWorktrees() {
  if (!gitDialog.open || !gitCwd || !$("git-worktrees-view").hidden) return;
  showGitSection(true);
  const request = ++worktreeRequest;
  const list = $("git-worktrees-list"), status = $("git-worktrees-status");
  list.hidden = true; list.replaceChildren(); status.textContent = "Loading worktrees…";
  try {
    const result = await gitCall("worktrees");
    if (request !== worktreeRequest || !gitDialog.open) return;
    if (result.state !== "ready") {
      status.textContent = result.state === "missing" ? "Project directory is missing." : "This project is not a Git repository.";
      return;
    }
    const rows = result.worktrees.map(({ path, primary, branch, description }) => {
      const folders = path.split(/[\\/]/).filter(Boolean);
      const folder = folders.at(-1);
      const name = primary ? "Main checkout" : branch || (folder === "workspace" ? folders.at(-2) : folder) || path;
      const row = el("li", "git-worktree");
      row.append(gitText("h3", "", name), gitText("p", "git-worktree-purpose" + (description ? "" : " meta"), description || "No description"), gitText("code", "git-worktree-path", path));
      return row;
    });
    list.append(...rows); list.hidden = !rows.length;
    status.textContent = rows.length ? `${rows.length} registered ${rows.length === 1 ? "worktree" : "worktrees"}` : "No registered worktrees.";
  } catch (error) {
    if (request === worktreeRequest && gitDialog.open) status.textContent = error.message;
  }
}
async function openGitGraph() {
  if (view !== "project" || !project) return;
  clearGitView(); gitCwd = project; const epoch = gitEpoch; gitError("");
  $("git-context").textContent = gitCwd; gitState("Loading repository…"); $("git-controls").hidden = true; $("git-more").hidden = true;
  ++worktreeRequest; showGitSection(false); gitDialog.showModal();
  try {
    const repo = await gitCall("repo");
    if (epoch !== gitEpoch || !gitDialog.open) return;
    gitSnapshot = repo.snapshot || "";
    if (repo.state !== "ready" && repo.state !== "unborn") { gitState(repo.state === "missing" ? "Project directory is missing." : "This project is not a Git repository."); return; }
    const records = [];
    if (repo.detached || repo.state === "unborn") {
      const headLabel = repo.detached ? `Detached HEAD (${repo.head})` : `${repo.current ?? "HEAD"}`;
      records.push({ name: headLabel, key: "HEAD", kind: "local", copyable: repo.state === "unborn" && !!repo.current });
    }
    for (const branch of repo.branches) records.push({ name: branch.name, key: branch.key, kind: branch.kind, copyable: true });
    $("git-current").textContent = `Main project checkout: ${repo.checkout?.branch ? `${repo.checkout.branch} · ${repo.checkout.path}` : repo.checkout?.detached ? `detached HEAD (${repo.checkout.head}) · ${repo.checkout.path}` : repo.checkout?.path || "state unavailable"}`;
    const chat = repo.chatWorktree;
    $("git-chat-worktree").textContent = chat?.path ? `Active chat worktree: ${chat.path} · ${chat.detached ? `detached HEAD (${chat.head || "unknown"})` : chat.branch || "branch unknown"}` : chat?.state === "unavailable" ? "Active chat worktree: unavailable (no recorded worktree)" : chatScope ? "Active chat worktree: unavailable (no recorded worktree)" : "No active chat context; project only.";
    $("git-controls").hidden = false;
    const initial = repo.defaultBranch || "HEAD";
    const initialRecord = records.find(record => record.key === initial) || records.find(record => record.key === "HEAD") || records[0];
    let selectedBranch = null;
    const closeBranchPicker = () => {
      $("git-branch-options").hidden = true;
      $("git-branch-trigger").setAttribute("aria-expanded", "false");
      $("git-branch-trigger").focus();
    };
    const selectBranch = record => {
      if (!record) return;
      closeBranchPicker();
      if (selectedBranch?.key === record.key) return;
      selectedBranch = record; resetGitHistory(); gitBranch = record.key;
      $("git-branch-trigger").textContent = `Viewing: ${record.name}`;
      $("git-branch-copy-current").hidden = !record.copyable;
      if (record.key === initial) gitView = repo.defaultView || "";
      if (repo.state === "unborn" && record.key === "HEAD") gitState("The current branch has no commits yet.");
      else void loadGitHistory(gitEpoch);
    };
    const search = $("git-branch-search");
    search.oninput = () => renderGitBranches(records, selectBranch);
    search.onkeydown = event => {
      if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
      const matches = filteredGitBranches(records);
      if (matches.length === 1) { event.preventDefault(); selectBranch(matches[0]); }
    };
    $("git-branch-trigger").onclick = () => {
      const panel = $("git-branch-options"), opening = panel.hidden;
      panel.hidden = !opening; $("git-branch-trigger").setAttribute("aria-expanded", String(opening));
      if (opening) { $("git-branch-search").value = ""; renderGitBranches(records, selectBranch); $("git-branch-search").focus(); }
    };
    $("git-branch-options").onkeydown = event => {
      if (event.key === "Escape") { event.preventDefault(); closeBranchPicker(); }
    };
    $("git-branch-copy-current").onclick = async () => {
      if (!selectedBranch?.copyable) return;
      const copiedName = selectedBranch.name;
      const selectionEpoch = gitEpoch;
      const stillCurrent = () => selectionEpoch === gitEpoch && gitDialog.open;
      try {
        await navigator.clipboard.writeText(copiedName);
        if (stillCurrent()) gitCopyStatus(`Copied ${copiedName}.`);
      } catch {
        if (stillCurrent()) gitCopyStatus(`Couldn’t copy ${copiedName}.`);
      }
    };
    selectBranch(initialRecord);
  } catch (e) { if (epoch === gitEpoch) { gitState(""); gitError(e.message); } }
}
$("git-graph-open").addEventListener("click", () => void openGitGraph());
$("git-close").addEventListener("click", () => gitDialog.close());
gitDialog.addEventListener("close", () => { ++worktreeRequest; clearGitView(); });
$("git-view-graph").addEventListener("click", () => { ++worktreeRequest; showGitSection(false); });
$("git-view-worktrees").addEventListener("click", () => void showWorktrees());
$("git-more").addEventListener("click", () => { const epoch = gitEpoch; if (gitNext) void loadGitHistory(epoch, gitNext); });
async function poll() {
  await refresh();
  setTimeout(poll, 5000);
}
void poll();
