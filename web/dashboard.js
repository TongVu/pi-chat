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
const overviewStatuses = ["working", "ready", "disconnected", "error"];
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
let gitProject = "", gitOpenIntent = 0, gitModule, projectGit;
let statusFilter;
let lastData;
let refreshInFlight;
let connected = false;
let reviewSessionId;
let reviewMode = "quick";
let reviewGeneration = 0;
let directoryPickerModule, openingDirectoryPicker = false;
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
      const review = el("button", "verify-agent", "Review changes");
      review.type = "button";
      review.dataset.place = "review";
      review.dataset.id = session.id;
      setTooltip(review, "Review changes in this session’s worktree");
      row.append(review);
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
  const model = dashboardViewModel({ sessions, projects, view, project, statusFilter, search: filter.value });
  view = model.view;
  statusFilter = model.statusFilter;
  createChatButton.disabled = !projects.length;
  sidebar(model.sidebarGroups);
  $("heading").textContent = model.heading;
  const { path } = model;
  directory.hidden = !path;
  $("git-graph-open").hidden = !path;
  if (path !== gitProject) {
    gitProject = path;
    ++gitOpenIntent;
    projectGit?.projectChanged(path);
  }
  if (projectPath.textContent !== path) {
    projectPath.textContent = path;
    projectPathStatus.textContent = "";
  }
  $("summary").textContent = model.summary;
  stats.replaceChildren(...model.overview.map(({ state, count, selected }) => {
    const stat = el(model.canFilterStatus ? "button" : "div", "stat");
    if (model.canFilterStatus) {
      stat.type = "button";
      stat.dataset.statusFilter = state;
      stat.setAttribute("aria-controls", "sessions");
      stat.setAttribute("aria-pressed", String(selected));
    }
    stat.append(pill(state, state === "error" ? "Errors" : statuses[state]), el("b", "", count));
    return stat;
  }));
  clearStatus.hidden = !statusFilter;
  const visible = model.cardGroups.map(([cwd, items]) => cards(cwd, items, model.namesById));
  $("sessions").replaceChildren(...(model.empty ? [el("p", "sub", model.empty)] : visible));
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

// Keep the required, DOM-free model in the classic entry so old listeners that
// only serve dashboard.js can still render sessions without any sibling assets.
function dashboardViewModel({ sessions, projects, view, project, statusFilter, search }) {
  if (view === "project" && !projects.includes(project) && !sessions.some(({ cwd }) => cwd === project)) {
    view = "all";
    statusFilter = undefined;
  }
  const query = search.trim().toLowerCase();
  const matches = sessions.filter(({ name, cwd, bookmarked }) =>
    (view !== "bookmarks" || bookmarked) && (name.toLowerCase().includes(query) || cwd.toLowerCase().includes(query)));
  matches.sort((a, b) => priority.indexOf(a.status) - priority.indexOf(b.status) || b.modified - a.modified);
  const groups = new Map();
  for (const session of matches) {
    if (!groups.has(session.cwd)) groups.set(session.cwd, []);
    groups.get(session.cwd).push(session);
  }
  for (const cwd of projects) {
    if (view !== "bookmarks" && !groups.has(cwd) && cwd.toLowerCase().includes(query)) groups.set(cwd, []);
  }
  // Order projects independently of their sessions' status and recency.
  const sidebarGroups = new Map([...groups].sort(([a], [b]) =>
    projectName(a).localeCompare(projectName(b)) || (a < b ? -1 : a > b ? 1 : 0)));

  // Search, bookmarks and project scope narrow the overview; the status and
  // attention filters narrow only the cards.
  const scope = view === "project" ? sidebarGroups.get(project) ?? [] : matches;
  const counts = Object.fromEntries(Object.keys(statuses).map((state) => [state, 0]));
  for (const session of scope) counts[session.status]++;
  const total = `${scope.length} ${scope.length === 1 ? "session" : "sessions"}`;
  const attention = counts.ready + counts.error;
  const cardGroups = [];
  for (const [cwd, items] of sidebarGroups) {
    if (view === "project" && cwd !== project) continue;
    const selected = statusFilter ? items.filter(({ status }) => status === statusFilter)
      : view === "attention" ? items.filter(({ status }) => status === "ready" || status === "error") : items;
    if (selected.length) cardGroups.push([cwd, selected]);
  }
  const empty = cardGroups.length ? ""
    : statusFilter ? "No sessions match the status filter in the current view."
    : query ? "No sessions match this filter in the current view."
    : view === "attention" ? "No ready or failed chats right now."
    : view === "bookmarks" ? "No bookmarks yet. Use the bookmark button on a session card to add one."
    : projects.length ? "No sessions here yet. Use Create new chat to get started." : "No Pi sessions found.";
  return {
    view, statusFilter, sidebarGroups, cardGroups, empty,
    namesById: new Map(sessions.map(({ id, name }) => [id, name])),
    heading: view === "project" ? projectName(project)
      : view === "attention" ? "Needs attention" : view === "bookmarks" ? "Bookmarks" : "All sessions",
    path: view === "project" ? project ?? "" : "",
    summary: view === "attention" ? `${attention} of ${total} need attention`
      : `${total} · ${attention} need attention · ${counts.saved} saved`,
    canFilterStatus: view === "all" || view === "project",
    overview: overviewStatuses.map((state) => ({ state, count: counts[state], selected: statusFilter === state })),
  };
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

let noticeTimer;
function dismissNotice() {
  clearTimeout(noticeTimer);
  noticeTimer = undefined;
  $("notice").hidden = true;
}

function notice(message, error = false, command = "") {
  clearTimeout(noticeTimer);
  $("notice").hidden = false;
  $("notice").dataset.error = String(error);
  $("message").textContent = message;
  $("manual").hidden = !command;
  $("command").value = command;
  noticeTimer = error || command ? undefined : setTimeout(dismissNotice, 5000);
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
    else dismissNotice();
  } catch (error) {
    notice(error.message, true);
  } finally {
    pending.delete(id);
    render();
    await refresh();
  }
}

async function openDirectoryDialog(forkSource) {
  if (openingDirectoryPicker) return;
  openingDirectoryPicker = true;
  hideTooltip();
  const currentProject = view === "project" ? project : undefined;
  try {
    // Older listeners can serve Dashboard without knowing this optional sibling asset.
    directoryPickerModule ??= import("./dashboard-directory-picker.js").then(({ mountDashboardDirectoryPicker }) =>
      mountDashboardDirectoryPicker(window, {
        projects: () => projects, projectName, forkLabel,
        async submit({ source, cwd }) {
          const result = source ? await api("/api/session/fork-directory", { id: source.id, cwd }) : await api("/api/session/new", { cwd });
          notice(result.message || (source ? "Opening the fork in another directory." : "Open a fresh Pi session in this project."), false, result.command);
          void refresh();
        },
      }));
    const picker = await directoryPickerModule;
    picker.open({ forkSource, currentProject });
  } catch {
    notice("The directory picker could not load. Reload Pi and reopen the dashboard.", true);
  } finally {
    openingDirectoryPicker = false;
  }
}

createChatButton.addEventListener("click", () => void openDirectoryDialog());

const reviewDialog = $("review-dialog");
const reviewIntent = $("review-intent");
const reviewStatus = $("review-status");
const reviewReport = $("review-report");
const reviewSubmit = $("review-submit");
function invalidateReviewRequest() {
  reviewGeneration++;
  reviewSubmit.disabled = false;
}
function selectReviewMode(mode) {
  invalidateReviewRequest();
  reviewMode = mode;
  for (const button of document.querySelectorAll("[data-review-mode]")) button.setAttribute("aria-pressed", String(button.dataset.reviewMode === mode));
  $("review-team-options").hidden = mode !== "team";
  reviewSubmit.textContent = mode === "team" ? "Start Team review" : "Quick review";
  reviewStatus.textContent = "";
  reviewReport.replaceChildren();
}
function openReview(id) {
  reviewSessionId = id;
  reviewIntent.value = "";
  selectReviewMode("quick");
  reviewDialog.showModal();
}
function renderTeamReport(result) {
  reviewReport.replaceChildren();
  const report = result.report;
  if (typeof report === "string") reviewReport.append(el("p", "", report));
  else if (report && typeof report === "object") {
    const sections = [["whatChanged", "What changed"], ["readingOrder", "Reading order"], ["findings", "Findings"], ["unreviewedAreas", "Unreviewed areas"], ["remainingChecks", "Remaining checks"]];
    let rendered = 0;
    for (const [key, label] of sections) {
      const value = report[key];
      if (value === undefined) continue;
      const section = el("section", "review-report-section");
      section.append(el("h3", "", label));
      if (key === "findings" && Array.isArray(value)) {
        const list = el("ul");
        for (const item of value) {
          const li = el("li");
          if (item && typeof item === "object") {
            li.append(el("strong", "", item.title || "Finding"));
            if (item.path) li.append(el("p", "", `File: ${item.path}`));
            if (item.trigger) li.append(el("p", "", `Trigger: ${item.trigger}`));
            if (item.consequence) li.append(el("p", "", `Consequence: ${item.consequence}`));
            if (item.evidence) li.append(el("p", "", `Evidence: ${item.evidence}`));
            if (item.conflict) li.append(el("p", "", "Reviewers disagreed; read this finding as unresolved."));
          } else li.textContent = String(item);
          list.append(li);
        }
        section.append(list);
      } else if (Array.isArray(value)) {
        const list = el("ul");
        for (const item of value) list.append(el("li", "", String(item)));
        section.append(list);
      } else section.append(el("p", "", String(value)));
      if (key === "whatChanged" && report.whatChangedEvidence) {
        const evidencePath = report.whatChangedEvidencePath ? ` (${report.whatChangedEvidencePath})` : "";
        section.append(el("p", "review-evidence", `Packet evidence${evidencePath}: ${report.whatChangedEvidence}`));
      }
      reviewReport.append(section);
      rendered++;
    }
    if (!rendered) reviewReport.append(el("p", "", "Main did not return a readable consolidated report."));
  } else reviewReport.append(el("p", "", "Main did not return a readable consolidated report."));
  const disclosures = [];
  if (result.packetOnly) disclosures.push("Packet-only review; reviewers did not reread files or run checks.");
  if (result.partialCoverage) disclosures.push("Coverage is partial.");
  if (result.roleFailures?.length) disclosures.push(`Role failures: ${result.roleFailures.map(item => `${item.role}: ${item.reason}`).join("; ")}.`);
  else if (result.failedRoles?.length) disclosures.push(`Failed roles: ${result.failedRoles.join(", ")}.`);
  if (result.unreviewed?.length) disclosures.push(`Unreviewed material: ${result.unreviewed.map(item => `${item.path} (${item.reason})`).join("; ")}.`);
  if (result.unrunTests) disclosures.push("Tests were not run.");
  if (disclosures.length) reviewReport.append(el("p", "review-disclosure", disclosures.join(" ")));
}
async function submitReview() {
  if (!reviewDialog.open || !reviewSessionId || reviewSubmit.disabled) return;
  const id = reviewSessionId;
  const mode = reviewMode;
  const generation = reviewGeneration;
  const isCurrent = () => generation === reviewGeneration && reviewSessionId === id && reviewMode === mode && reviewDialog.open;
  reviewSubmit.disabled = true;
  reviewStatus.textContent = mode === "team" ? "Capturing and reviewing the frozen packet…" : "Starting independent Quick review…";
  reviewReport.replaceChildren();
  try {
    if (mode === "quick") {
      const result = await api("/api/session/verify", { id });
      if (isCurrent()) reviewStatus.textContent = result.message || "Quick review opened.";
      return;
    }
    const intent = reviewIntent.value.trim();
    if (!intent) { reviewStatus.textContent = "Enter a short intent for Team review."; return; }
    const started = await api("/api/session/review-team", { id, intent });
    if (!isCurrent()) return;
    let result;
    do {
      await new Promise(resolve => setTimeout(resolve, 500));
      if (!isCurrent()) return;
      result = await api(`/api/session/review-team?job=${encodeURIComponent(started.job)}`);
      if (!isCurrent()) return;
    } while (result.status === "running");
    renderTeamReport(result);
    reviewStatus.textContent = result.status === "complete" ? "Main’s consolidated report" : "Main’s report (partial or failed)";
  } catch (error) { if (isCurrent()) reviewStatus.textContent = error.message; }
  finally { if (isCurrent()) reviewSubmit.disabled = false; }
}
document.querySelectorAll("[data-review-mode]").forEach(button => button.addEventListener("click", () => {
  if (reviewDialog.open && button.dataset.reviewMode !== reviewMode) selectReviewMode(button.dataset.reviewMode);
}));
reviewSubmit.addEventListener("click", submitReview);
$("review-cancel").addEventListener("click", () => {
  invalidateReviewRequest();
  reviewSessionId = undefined;
  reviewDialog.close();
});
reviewDialog.addEventListener("close", () => {
  if (!reviewDialog.open) {
    invalidateReviewRequest();
    reviewSessionId = undefined;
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
  } else if (place === "review") {
    event.preventDefault();
    event.stopPropagation();
    openReview(id);
  } else if (place === "bookmark") void toggleBookmark(id);
  else if (place === "archive") void archiveChat(id);
  else if (place === "stop") void stopChat(id);
  else if (place === "restore") void restoreChat(button);
  else if (place === "fork") {
    const source = sessions.find((item) => item.id === id && item.canForkDirectory);
    if (source) void openDirectoryDialog(source);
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
$("dismiss").addEventListener("click", dismissNotice);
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
$("git-graph-open").addEventListener("click", async () => {
  if (!gitProject) return;
  const cwd = gitProject, intent = ++gitOpenIntent;
  // Keep dashboard startup independent of Git, including on older Pi listeners.
  gitModule ??= import("./dashboard-git.js").then(({ mountDashboardGit }) =>
    projectGit = mountDashboardGit(window, { api, chatScope }));
  try {
    const dialog = await gitModule;
    if (intent === gitOpenIntent) await dialog.open(cwd);
  } catch {
    if (intent === gitOpenIntent) notice("Project Git could not load. Reload Pi and reopen the dashboard.", true);
  }
});
async function poll() {
  await refresh();
  setTimeout(poll, 5000);
}
void poll();
