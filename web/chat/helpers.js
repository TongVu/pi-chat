import { helperPet } from "./team-pets.js";

const names = { scout: "Scout", verifier: "Verifier" };
const labels = { ready: "Ready", starting: "Starting", working: "Working", done: "Finished", stopped: "Stopped", cancelled: "Cancelled", error: "Error" };
const fileActions = { read: "Read", list: "List paths", search: "Search literal content" };
const coverageLabels = { complete: "Complete for this scope", limited: "Limited coverage", error: "Request failed" };

export function mountHelpers(window, { api, onAvailable = () => {} }) {
  const { document } = window;
  const root = document.getElementById("helpers-monitor");
  const toggle = document.getElementById("helpers-enabled");
  const stop = document.getElementById("helpers-stop");
  const status = document.getElementById("helpers-status");
  const cards = document.getElementById("helpers-cards");
  const chip = document.getElementById("helpers-chip");
  const summary = document.getElementById("agents-helper-summary");
  const dialog = document.getElementById("helper-dialog");
  const dialogTitle = document.getElementById("helper-dialog-title");
  const dialogPet = document.getElementById("helper-dialog-pet");
  const dialogState = document.getElementById("helper-dialog-state");
  const dialogContent = document.getElementById("helper-dialog-content");
  const closeDialog = document.getElementById("helper-dialog-close");
  const profileControls = document.getElementById("helper-profile-controls");
  const profileStatus = document.getElementById("helper-profile-status");
  const coding = document.getElementById("coding-worker");
  const codingToggle = document.getElementById("coding-worker-enabled");
  const codingStatus = document.getElementById("coding-worker-status");
  const codingStop = document.getElementById("coding-worker-stop");
  const codingResult = document.getElementById("coding-worker-result");
  const codingReport = document.getElementById("coding-worker-report");
  const runDetails = document.getElementById("helper-run-details");
  let selected, renderedProfile, renderedRun;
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
  function feedback(node, text, error = false) {
    node.classList.toggle("error", error);
    node.textContent = text;
  }
  async function action(body) {
    const resetToggle = () => {
      if (body.action === "toggle") toggle.checked = !!snapshotData?.enabled;
      if (body.action === "coding-toggle") codingToggle.checked = !!snapshotData?.coding?.enabled;
    };
    if (busy) { resetToggle(); return; }
    busy = true;
    const profile = body.action === "profile";
    const message = profile ? profileStatus : body.action.startsWith("coding-") ? codingStatus : status;
    const visible = () => !profile || (dialog.open && selected === body.id);
    feedback(message, body.action === "stop" ? "Stopping helpers…" : "Saving…");
    try {
      const data = await api("/api/helpers", body);
      if (Number.isInteger(data?.revision) && data.revision >= revision) render(data);
      if (profile && visible()) feedback(message, "Saved for this chat.");
    } catch (error) {
      resetToggle();
      if (visible()) feedback(message, error.message || "Could not update helpers.", true);
      if (!profile) renderActivity(snapshotData, message.textContent);
    } finally { busy = false; }
  }
  toggle.addEventListener("change", () => void action({ action: "toggle", enabled: toggle.checked }));
  stop.addEventListener("click", () => {
    if (requestId) void action({ action: "stop", requestId });
  });
  codingToggle.addEventListener("change", () => void action({ action: "coding-toggle", enabled: codingToggle.checked }));
  codingStop.addEventListener("click", () => {
    if (snapshotData?.coding?.id) void action({ action: "coding-stop", id: snapshotData.coding.id });
  });

  const roster = Object.fromEntries(Object.entries(names).map(([id, name]) => {
    const button = el("button", "secondary helper-card");
    button.type = "button";
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-controls", dialog.id);
    button.title = `View ${name} details and settings`;
    const sprite = el("span", "helper-card-pet");
    sprite.innerHTML = helperPet(id); // Generated only from local pixel constants.
    const gear = el("span", "helper-card-gear");
    gear.setAttribute("aria-hidden", "true");
    gear.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="m19.4 15 .1.1 1.4 1.1-1.4 2.4-1.7-.6a8 8 0 0 1-1.5.9l-.3 1.8h-2.8l-.3-1.8a8 8 0 0 1-1.5-.9l-1.7.6-1.4-2.4 1.4-1.1a7 7 0 0 1 0-1.8l-1.4-1.1 1.4-2.4 1.7.6a8 8 0 0 1 1.5-.9l.3-1.8h2.8l.3 1.8a8 8 0 0 1 1.5.9l1.7-.6 1.4 2.4-1.4 1.1a7 7 0 0 1 0 1.8Z"/></svg>';
    const state = el("span", "helper-state");
    button.append(sprite, el("strong", "", name), state, gear);
    button.addEventListener("click", () => {
      selected = id;
      renderedProfile = renderedRun = undefined;
      dialogTitle.textContent = name;
      dialogPet.innerHTML = helperPet(id);
      feedback(profileStatus, "");
      renderDialog(snapshotData);
      dialog.showModal();
      dialogContent.scrollTop = 0;
      closeDialog.focus();
    });
    cards.append(button);
    return [id, { button, state }];
  }));
  closeDialog.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    roster[selected]?.button.focus({ preventScroll: true });
    selected = undefined;
  });

  function modelControl(id, profile, models) {
    const wrap = el("div", "helper-model-picker");
    const modelLabel = el("label", "helper-control-label", "Model");
    const input = el("input"); input.type = "text"; input.setAttribute("role", "combobox");
    input.id = modelLabel.htmlFor = `helper-${id}-model`;
    input.dataset.helperFocus = "model";
    input.setAttribute("aria-label", `${names[id]} model`); input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-expanded", "false"); input.placeholder = "Search models"; input.autocomplete = "off";
    let chosenModel = models.find(m => m.key === profile.model);
    input.value = chosenModel?.label ?? profile.model;
    const list = el("ul"); list.setAttribute("role", "listbox"); list.hidden = true;
    list.id = `helper-${id}-models`;
    list.setAttribute("aria-label", `${names[id]} models`);
    input.setAttribute("aria-controls", list.id);
    const noMatches = el("small", "helper-no-matches", "No matching models."); noMatches.hidden = true;
    let options = [], active = -1;
    const resetActive = () => { active = -1; input.removeAttribute("aria-activedescendant"); };
    const close = () => {
      list.hidden = noMatches.hidden = true;
      input.setAttribute("aria-expanded", "false");
      input.value = chosenModel?.label ?? profile.model;
      resetActive();
    };
    const show = (query = input.value) => {
      const q = query.toLowerCase().trim();
      options = models.filter(m => m.label.toLowerCase().includes(q) || m.key.toLowerCase().includes(q));
      resetActive();
      list.replaceChildren(...options.map((m, i) => { const li = el("li", "", m.label); li.role = "option"; li.id = `helper-${id}-option-${i}`; li.dataset.index = i; li.setAttribute("aria-selected", "false"); return li; }));
      list.hidden = !options.length; noMatches.hidden = !!options.length; input.setAttribute("aria-expanded", String(!!options.length));
    };
    const effort = el("div", "helper-efforts"); effort.setAttribute("role", "group"); effort.setAttribute("aria-label", `${names[id]} thinking effort`);
    const unavailable = el("small", "helper-unavailable");
    const drawEfforts = () => {
      effort.replaceChildren();
      for (const level of chosenModel?.efforts ?? []) {
        const button = el("button", "secondary", level === "xhigh" ? "Extra high" : level[0].toUpperCase() + level.slice(1));
        button.type = "button"; button.dataset.helperFocus = `effort-${level}`;
        button.setAttribute("aria-pressed", String(chosenModel.key === profile.model && profile.effort === level));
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
    input.addEventListener("focus", () => input.select());
    input.addEventListener("click", () => { if (list.hidden && noMatches.hidden) show(""); });
    input.addEventListener("input", () => show());
    input.addEventListener("blur", close);
    list.addEventListener("mousedown", e => e.preventDefault());
    list.addEventListener("click", e => choose(options[Number(e.target.closest("[data-index]")?.dataset.index)]));
    input.addEventListener("keydown", e => {
      if (e.isComposing) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (list.hidden && noMatches.hidden) show("");
        if (!options.length) return;
        active = active < 0 && e.key === "ArrowUp" ? options.length - 1
          : Math.max(0, Math.min(options.length - 1, active + (e.key === "ArrowDown" ? 1 : -1)));
        [...list.children].forEach((li, i) => li.setAttribute("aria-selected", String(i === active)));
        const option = list.children[active];
        input.setAttribute("aria-activedescendant", option.id);
        option.scrollIntoView?.({ block: "nearest" });
      } else if (e.key === "Enter" && !list.hidden) {
        e.preventDefault(); choose(options[active] ?? (options.length === 1 ? options[0] : undefined));
      } else if (e.key === "Escape" && (!list.hidden || !noMatches.hidden)) { e.preventDefault(); close(); input.select(); }
    });
    drawEfforts();
    wrap.append(modelLabel, input, list, noMatches, el("span", "helper-control-label", "Thinking effort"), effort, unavailable);
    return wrap;
  }

  const label = (state) => labels[state] ?? state;

  function renderDialog(data) {
    const profile = data.profiles[selected];
    const card = data.cards[selected] ?? { status: "ready" };
    const state = label(card.status);
    if (dialogState.textContent !== state) dialogState.textContent = state;

    // Activity updates should not replace the model picker while someone is typing.
    const profileKey = JSON.stringify([profile, data.models]);
    if (profileKey !== renderedProfile) {
      const focused = document.activeElement?.dataset?.helperFocus;
      profileControls.replaceChildren(modelControl(selected, profile, data.models));
      if (focused) profileControls.querySelector(`[data-helper-focus="${focused}"]`)?.focus({ preventScroll: true });
      renderedProfile = profileKey;
    }

    const launchModel = data.models.find(m => m.key === card.model)?.label ?? card.model;
    const runKey = JSON.stringify([card, launchModel]);
    if (runKey === renderedRun) return;
    renderedRun = runKey;
    const title = el("h3", "", "Run details"); title.id = "helper-run-title";
    runDetails.replaceChildren(title);
    if (card.status === "ready") runDetails.append(el("p", "helper-launch", "No activity yet."));
    if (launchModel) runDetails.append(el("p", "helper-launch", `Launch settings: ${launchModel} · ${card.effort}`));
    if (card.brief) runDetails.append(el("h4", "", "Assigned brief"), el("p", "helper-text", card.brief));
    if (card.review) runDetails.append(el("p", "helper-launch", `Approved review packet: ${card.review} · no live workspace access`));
    if (card.activity?.length) {
      const list = el("ul", "helper-activity");
      for (const item of card.activity) {
        const parts = [fileActions[item.kind] ?? item.kind, item.path, item.query, coverageLabels[item.coverage]];
        list.append(el("li", "", parts.filter(Boolean).join(" · ")));
      }
      runDetails.append(el("h4", "", "File activity"), list);
      if (card.activity.some(({ coverage }) => coverage === "limited" || coverage === "error")) {
        runDetails.append(el("p", "helper-launch", "Limited or failed discovery cannot rule out matches. Narrow to a relative project subtree or read a known file directly."));
      }
    }
    if (card.finding) runDetails.append(el("h4", "", "Worker report (not independently verified)"), el("p", "helper-text", card.finding));
    if (card.error) runDetails.append(el("p", "helper-error", card.error));
  }

  function render(data) {
    snapshotData = data;
    revision = data.revision;
    toggle.checked = data.enabled;
    requestId = data.requestId;
    stop.hidden = !data.canStop || !requestId;
    feedback(status, data.enabled ? "Allowed for this chat" : "Off for this chat");
    const worker = data.coding;
    coding.hidden = !worker;
    if (worker) {
      codingToggle.checked = worker.enabled;
      codingToggle.disabled = !worker.supported;
      codingStop.hidden = !["preparing", "working"].includes(worker.state);
      codingResult.hidden = !worker.report;
      codingReport.textContent = [worker.report, worker.patchIssue].filter(Boolean).join("\n\n");
      feedback(codingStatus, worker.error ?? (worker.state === "preparing" ? "Preparing snapshot…" : worker.state === "working" ? "Working in parallel…" :
        worker.state === "done" ? "Finished · Main can collect the result" : worker.state === "stopped" ? "Stopped" :
        !worker.supported ? "Requires Linux and Bubblewrap" : worker.enabled ? "Ready · isolated snapshot, offline shell" : "Off for this chat"), !!worker.error);
    }
    for (const [id, { button, state }] of Object.entries(roster)) {
      const current = data.cards[id]?.status ?? "ready";
      button.dataset.state = current;
      state.textContent = label(current);
    }
    renderActivity(data);
    if (dialog.open) renderDialog(data);
  }

  function renderActivity(data, warning = "") {
    const active = [], warnings = warning ? [warning] : [];
    for (const [id, name] of Object.entries(names)) {
      const card = data?.cards[id];
      if (["starting", "working"].includes(card?.status)) active.push(name);
      if (card?.error || card?.status === "error") warnings.push(`${name}: ${card.error || "request failed"}`);
      if (card?.activity?.some(({ coverage }) => coverage === "error")) warnings.push(`${name}: discovery failed`);
      if (card?.activity?.some(({ coverage }) => coverage === "limited")) warnings.push(`${name}: limited coverage`);
    }
    if (["preparing", "working"].includes(data?.coding?.state)) warnings.push(`Coding worker: ${data.coding.state}`);
    if (data?.coding?.error) warnings.push(`Coding worker: ${data.coding.error}`);
    const activity = active.length ? `Helpers working: ${active.join(", ")}` : "";
    const current = [activity, ...warnings].filter(Boolean).join(" · ");
    const text = current || (data ? `Sub-agents: ${data.enabled ? "ready" : "off"}` : "Sub-agents unavailable");
    if (summary.textContent !== text) summary.textContent = text;
    if (chip) {
      chip.hidden = !current;
      if (chip.textContent !== current) chip.textContent = current;
    }
  }
  async function loadSnapshot() {
    try {
      const data = await api("/api/helpers");
      if (data.revision < revision) return;
      root.hidden = false;
      onAvailable();
      if (data.revision !== revision || !snapshotData || status.classList.contains("error")) render(data);
      else renderActivity(data);
    } catch (error) {
      if (error.status === 404 || error.status === 410) return;
      feedback(status, error.message || "Helper monitor is unavailable.", true);
      renderActivity(undefined, status.textContent);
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
