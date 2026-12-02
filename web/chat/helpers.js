import { helperPet } from "./team-pets.js";

const names = { scout: "Scout", verifier: "Verifier" };
const labels = { ready: "Ready", starting: "Starting", working: "Working", done: "Finished", stopped: "Stopped", cancelled: "Cancelled", error: "Error" };

export function mountHelpers(window, { api }) {
  const { document } = window;
  const root = document.getElementById("helpers-monitor");
  const toggle = document.getElementById("helpers-enabled");
  const stop = document.getElementById("helpers-stop");
  const status = document.getElementById("helpers-status");
  const cards = document.getElementById("helpers-cards");
  const chip = document.getElementById("helpers-chip");
  const fold = document.getElementById("helpers-fold");
  const body = document.getElementById("helpers-body");
  const expanded = new Set();
  let revision = -1;
  let snapshotData;
  let refreshInFlight;
  let pendingRevision = -1;
  let busy = false;
  let requestId;

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  async function action(body) {
    if (busy) return;
    busy = true;
    status.textContent = "Saving…";
    try {
      const data = await api("/api/helpers", body);
      if (Number.isInteger(data?.revision)) render(data);
    } catch (error) { status.textContent = error.message || "Could not update helper settings."; }
    finally { busy = false; }
  }
  fold?.addEventListener("click", () => {
    const open = fold.getAttribute("aria-expanded") !== "true";
    fold.setAttribute("aria-expanded", String(open));
    fold.setAttribute("aria-label", open ? "Fold sub-agents" : "Unfold sub-agents");
    fold.title = fold.getAttribute("aria-label");
    root.classList.toggle("helpers-folded", !open);
    if (body) body.hidden = !open;
  });
  toggle.addEventListener("change", () => void action({ action: "toggle", enabled: toggle.checked }));
  stop.addEventListener("click", () => {
    if (requestId) void action({ action: "stop", requestId });
  });

  function modelControl(id, profile, models) {
    const wrap = el("div", "helper-model-picker");
    const input = el("input"); input.type = "text"; input.setAttribute("role", "combobox");
    input.dataset.helperFocus = `${id}-model`;
    input.setAttribute("aria-label", `${names[id]} model`); input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-expanded", "false"); input.placeholder = "Search models"; input.autocomplete = "off";
    let chosenModel = models.find(m => m.key === profile.model);
    input.value = chosenModel?.label ?? profile.model;
    const list = el("ul"); list.setAttribute("role", "listbox"); list.hidden = true;
    const noMatches = el("small", "helper-no-matches", "No matching models."); noMatches.hidden = true;
    let options = [], active = -1;
    const close = () => { list.hidden = noMatches.hidden = true; input.setAttribute("aria-expanded", "false"); input.value = chosenModel?.label ?? profile.model; active = -1; };
    const show = () => {
      const q = input.value.toLowerCase().trim();
      const matches = models.filter(m => m.label.toLowerCase().includes(q) || m.key.toLowerCase().includes(q));
      options = matches; active = -1;
      list.replaceChildren(...matches.map((m, i) => { const li = el("li", "", m.label); li.role = "option"; li.id = `helper-${id}-option-${i}`; li.dataset.index = i; li.setAttribute("aria-selected", "false"); return li; }));
      list.hidden = !matches.length; noMatches.hidden = !!matches.length; input.setAttribute("aria-expanded", String(!!matches.length));
    };
    const effort = el("div", "helper-efforts"); effort.setAttribute("role", "group"); effort.setAttribute("aria-label", `${names[id]} thinking effort`);
    const unavailable = el("small", "helper-unavailable");
    const drawEfforts = () => {
      effort.replaceChildren();
      for (const level of chosenModel?.efforts ?? []) {
        const button = el("button", "secondary", level === "xhigh" ? "Extra high" : level[0].toUpperCase() + level.slice(1));
        button.type = "button"; button.dataset.helperFocus = `${id}-effort-${level}`;
        button.setAttribute("aria-pressed", String(profile.effort === level));
        button.disabled = !chosenModel || (chosenModel.key === profile.model && level === profile.effort);
        button.addEventListener("click", () => {
          if (chosenModel && (chosenModel.key !== profile.model || level !== profile.effort)) void action({ action: "profile", id, model: chosenModel.key, effort: level });
        });
        effort.append(button);
      }
      unavailable.textContent = !chosenModel
        ? "This saved model is unavailable. Choose an available model; no substitute will be used."
        : !chosenModel.efforts?.includes(profile.effort) && chosenModel.key === profile.model
          ? "This saved effort is unavailable. Choose a supported effort explicitly."
          : chosenModel.key !== profile.model && !chosenModel.efforts?.includes(profile.effort)
            ? "Choose a supported effort to save this model; no effort will be substituted."
            : "";
      unavailable.hidden = !unavailable.textContent;
    };
    const choose = (m) => {
      if (!m) return;
      chosenModel = m;
      close();
      input.value = m.label;
      drawEfforts();
      if (m.key !== profile.model && m.efforts?.includes(profile.effort)) void action({ action: "profile", id, model: m.key, effort: profile.effort });
    };
    input.addEventListener("focus", () => { input.select(); show(); });
    input.addEventListener("input", show);
    input.addEventListener("blur", close);
    list.addEventListener("mousedown", e => e.preventDefault());
    list.addEventListener("click", e => choose(options[Number(e.target.closest("[data-index]")?.dataset.index)]));
    input.addEventListener("keydown", e => {
      if (e.isComposing) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault(); if (list.hidden) show(); if (!options.length) return;
        active = Math.max(0, Math.min(options.length - 1, active + (e.key === "ArrowDown" ? 1 : -1)));
        [...list.children].forEach((li, i) => li.setAttribute("aria-selected", String(i === active)));
      } else if (e.key === "Enter") {
        e.preventDefault(); choose(options[active] ?? (options.length === 1 ? options[0] : undefined));
      } else if (e.key === "Escape" && !list.hidden) { e.preventDefault(); close(); input.select(); }
    });
    drawEfforts();
    wrap.append(input, list, noMatches, unavailable, effort);
    return wrap;
  }

  function render(data) {
    const focused = document.activeElement?.dataset?.helperFocus;
    snapshotData = data;
    revision = data.revision;
    toggle.checked = data.enabled;
    requestId = data.requestId;
    stop.hidden = !data.canStop || !requestId;
    status.textContent = data.enabled ? "Main may choose helpers for a normal request. Enabling does not start a run." : "Off. Main will not start helpers.";
    if (chip) {
      const active = ["scout", "verifier"].filter(id => ["starting", "working"].includes(data.cards[id]?.status));
      chip.hidden = !active.length;
      chip.textContent = active.length ? `Helpers working: ${active.map(id => names[id]).join(", ")}` : "";
    }
    cards.replaceChildren(...["scout", "verifier"].map(id => {
      const card = data.cards[id] ?? { status: "ready", activity: [] };
      // Avoid the transcript's global `article` grid/subgrid rule: helper cards are not transcript panes.
      const article = el("div", `helper-card helper-${id}`);
      const head = el("div", "helper-card-heading");
      const sprite = document.createElement("span"); sprite.innerHTML = helperPet(id); // Generated only from local pixel constants.
      const title = el("strong", "", names[id]); const state = el("span", "helper-state", labels[card.status] ?? card.status ?? "Ready");
      const button = el("button", "secondary helper-expand", expanded.has(id) ? "Hide details" : "Details"); button.type = "button"; button.dataset.helperFocus = `${id}-expand`; button.setAttribute("aria-expanded", String(expanded.has(id)));
      button.addEventListener("click", () => {
        expanded.has(id) ? expanded.delete(id) : expanded.add(id);
        if (snapshotData) render(snapshotData);
      });
      head.append(sprite, title, state, button); article.append(head);
      if (expanded.has(id)) {
        const detail = el("div", "helper-detail");
        const profile = data.profiles[id];
        const actualModel = data.models.find(m => m.key === (card.model ?? profile.model));
        const launchModel = actualModel?.label ?? (card.model ?? profile.model);
        detail.append(el("p", "helper-launch", `${launchModel} · ${card.effort ?? profile.effort}${card.status === "ready" ? " · next run" : " · launch settings"}`));
        if (card.brief) detail.append(el("h3", "", "Assigned brief"), el("p", "helper-text", card.brief));
        if (card.activity?.length) {
          detail.append(el("h3", "", "File activity")); const list = el("ul", "helper-activity");
          for (const item of card.activity) list.append(el("li", "", `${item.kind}${item.path ? ` · ${item.path}` : ""}${item.query ? ` · ${item.query}` : ""}`));
          detail.append(list);
        }
        if (card.finding) detail.append(el("h3", "", "Finding"), el("p", "helper-text", card.finding));
        if (card.error) detail.append(el("p", "helper-error", card.error));
        detail.append(el("h3", "", "Settings for this chat"), modelControl(id, profile, data.models));
        article.append(detail);
      }
      return article;
    }));
    if (focused) [...cards.querySelectorAll("[data-helper-focus]")].find(node => node.dataset.helperFocus === focused)?.focus({ preventScroll: true });
  }
  async function loadSnapshot() {
    try {
      const data = await api("/api/helpers");
      if (data.revision < revision) return;
      root.hidden = false;
      if (data.revision !== revision || !snapshotData) render(data);
    } catch (error) {
      if (error.status === 404 || error.status === 410) return;
      status.textContent = error.message || "Helper monitor is unavailable.";
    } finally {
      refreshInFlight = undefined;
    }
    const pending = pendingRevision;
    pendingRevision = -1;
    if (pending > revision) return refresh(pending);
  }
  function refresh(hint = false) {
    const knownRevision = Number.isInteger(hint) ? hint : undefined;
    // /api/response carries the controller revision, so unchanged state avoids a full
    // snapshot request. Coalesce polls that arrive while a newer snapshot is loading.
    if (knownRevision !== undefined && knownRevision <= revision) return Promise.resolve(snapshotData);
    if (refreshInFlight) {
      if (knownRevision !== undefined) pendingRevision = Math.max(pendingRevision, knownRevision);
      return refreshInFlight;
    }
    refreshInFlight = loadSnapshot();
    return refreshInFlight;
  }
  void refresh(true);
  return { refresh };
}
