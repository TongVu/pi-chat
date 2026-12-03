import { teamPet } from "./team-pets.js";
import { mountTeamResultViewer } from "./team-result-viewer.js";
import { mountTeamRoleSettings } from "./team-role-settings.js";
import { mountTeamForm } from "./team-form.js";

const labels = { queued: "Queued", working: "Working", paused: "Needs you", done: "Done", stopped: "Stopped", inactive: "Not selected" };
const verificationLabels = {
  planned: "Checks planned",
  "planning-blocked": "Planning blocked · resolve coverage",
  awaiting: "Awaiting Main verification",
  failed: "Checks failed",
  "not-run": "Required checks not run",
  changed: "Candidate changed · re-review required",
  verified: "Verified by Main",
};
const observedLabels = { pass: "Pass", fail: "Fail", "not run": "Not run" };

export function mountAgentTeam(window, { api, attachmentUi, onViewChange, focusMain = () => {}, status = () => {}, setTooltip = (target, text) => { target.title = text; } }) {
  const { document } = window;
  const $ = (id) => document.getElementById(id);
  const panel = $("team-panel"), viewToggle = $("team-view-toggle"), autoDelegateToggle = $("team-auto-delegate");
  const rosterTab = $("team-roster-tab"), contextTab = $("team-context-tab");
  const roles = $("team-roles"), transcript = $("team-transcript");
  const setup = $("team-setup"), resultView = $("team-result");
  const direction = $("team-direction"), stop = $("team-stop"), cancelStart = $("team-cancel-start");
  const input = $("team-input"), resume = $("team-resume");
  const feedbackButton = $("team-feedback"), resultButton = $("team-open-result"), applyButton = $("team-apply-result"), newTaskButton = $("team-new-task");
  let composingFeedback = false, newTaskSetup = false, showingResult = false, displayedRound = 0, applyInFlight = false;
  let displayedTaskId;
  const cards = new Map(), drafts = new Map();
  let selected, saved = false, opened = false, supported = false, disconnected = false, unavailable = false;
  let snapshot, pending = false, actionError = "", selection = 0;
  let autoDelegate, savingAutoDelegate = false;
  let transcriptRole, renderedMessages = [];
  const planSection = $("team-planned-changes"), planList = $("team-planned-changes-list");
  let renderedContext, renderedChecks;
  const resultViewer = mountTeamResultViewer(window);
  const form = mountTeamForm(window, {
    attachmentUi, setTooltip,
    onReadFiles() {
      actionError = "";
      syncSetup();
    },
    onShapingChange() {
      roleSettings.close();
      render();
    },
    onSubmit(draft) {
      return act(composingFeedback
        ? { action: "feedback", taskId: snapshot?.taskId, ...draft }
        : { action: "start", attemptGeneration: snapshot?.taskGeneration, ...draft,
          ...(form.includesProductOwner() ? { includeProductOwner: true } : {}) });
    },
  });
  const roleSettings = mountTeamRoleSettings(window, {
    save(role, settings, button) {
      if (pending || disconnected || !snapshot?.canStart) return;
      return act({ action: "settings", role, settings }, button);
    },
  });

  function renderRoleSettings() {
    if (!snapshot) return;
    const { roles, settings, modelChoices, phase, canStart } = snapshot;
    const beforeStart = phase === "idle" || (newTaskSetup && phase === "stopped" && canStart);
    roleSettings.render({ roles, settings, modelChoices, beforeStart, pending, disconnected, actionError });
  }

  function renderTeamMarkdown(target, html, text) {
    target.classList.toggle("team-markdown-plain", typeof html !== "string");
    if (typeof html === "string") target.innerHTML = html;
    else target.textContent = text;
  }

  function renderContext(requirement, taskBrief, plan, feedback) {
    const contextKey = JSON.stringify([requirement, taskBrief, plan, feedback]);
    if (contextKey === renderedContext) return;
    renderedContext = contextKey;
    for (const prefix of ["team-task", "team-result"]) {
      renderTeamMarkdown($(`${prefix}-brief`), taskBrief?.html, taskBrief?.markdown ?? requirement);
      const latest = $(`${prefix}-feedback`);
      latest.textContent = feedback ?? "";
      latest.parentElement.hidden = !feedback;
    }
    planList.replaceChildren(...plan.map(({ html, markdown }) => {
      const item = document.createElement("li");
      item.className = "team-markdown";
      renderTeamMarkdown(item, html, markdown);
      return item;
    }));
    planSection.hidden = !plan.length;
  }

  function renderVerification(checks = [], verification, label) {
    const key = JSON.stringify([checks, verification?.results, label]);
    if (key === renderedChecks) return;
    renderedChecks = key;
    const observations = new Map((verification?.results ?? []).map((result) => [result.id, result]));
    for (const prefix of ["team-task", "team-result"]) {
      $(`${prefix}-checks`).hidden = !checks.length && !label;
      $(`${prefix}-checks-status`).textContent = label ?? "";
      $(`${prefix}-checks-list`).replaceChildren(...checks.map(({ id, observe, expected, disposition, reason, selection }) => {
        const item = document.createElement("li");
        const title = document.createElement("strong");
        title.textContent = `${id}${disposition ? ` · ${disposition === "optional-manual" ? "optional/manual" : disposition}` : ""}`;
        item.append(title);
        const lines = [`Observe: ${observe}`, `Expected: ${expected}`];
        if (selection) lines.push(`Frozen evidence: ${selection.file} · ${selection.name}`);
        if (reason) lines.push(`Coverage note: ${reason}`);
        const result = observations.get(id);
        if (result) lines.push(`Observed (${observedLabels[result.status]}): ${result.details}`);
        else if (disposition === "optional-manual") lines.push("Observed (Not run): not run — optional/manual");
        for (const line of lines) {
          const detail = document.createElement("div");
          detail.textContent = line;
          item.append(detail);
        }
        return item;
      }));
    }
  }

  function updateAutoDelegate() {
    if (!autoDelegateToggle) return;
    autoDelegateToggle.hidden = saved || typeof autoDelegate !== "boolean";
    autoDelegateToggle.disabled = savingAutoDelegate || disconnected || !snapshot?.canStart;
    autoDelegateToggle.setAttribute("aria-checked", String(autoDelegate === true));
    const autoDelegateHint = autoDelegate ? "Auto-delegate to Teams is on. Main chat can start Teams when a request benefits from multiple roles." :
      "Auto-delegate to Teams is off. Ask Main chat to delegate and review the brief before it starts.";
    setTooltip(autoDelegateToggle, `${autoDelegateHint} To add Product Owner shaping, begin your Main request with its own line: Include Product Owner for shaping.`);
  }
  autoDelegateToggle?.addEventListener("click", async () => {
    if (autoDelegateToggle.hidden || autoDelegateToggle.disabled) return;
    const enabled = !autoDelegate;
    savingAutoDelegate = true;
    updateAutoDelegate();
    try {
      const result = await api("/api/team", { action: "auto-delegate", enabled });
      autoDelegate = result.autoDelegate;
    } catch (error) {
      status(error.message, true);
    } finally {
      savingAutoDelegate = false;
      updateAutoDelegate();
      void refresh(true);
    }
  });

  function setView(id, result = false) {
    const roleChanged = id !== selected;
    if (!roleChanged && showingResult === result) return;
    showingResult = result;
    if (roleChanged) {
      if (selected) drafts.set(selected, input.value);
      selected = id;
      if (snapshot) snapshot = { ...snapshot, messages: undefined };
      input.value = drafts.get(id) ?? "";
      selection++;
      $("team-conversation").hidden = !id;
    }
    render();
    onViewChange();
    if (roleChanged && id) void refresh(true);
  }

  function backToMain() {
    setView(undefined);
    focusMain();
  }

  const context = $("team-context"), contextContent = $("team-context-content"), expandContext = $("team-expand-context");
  const contextDialog = $("team-context-dialog"), contextReader = $("team-context-reader"), closeContext = $("team-close-context");
  let contextScroll = 0;
  setTooltip(expandContext, expandContext.getAttribute("aria-label"));
  expandContext.addEventListener("click", () => {
    if (!opened || context.hidden || contextContent.parentElement !== context) return;
    contextScroll = panel.scrollTop;
    contextReader.append(contextContent);
    contextDialog.showModal();
    closeContext.focus();
    contextReader.scrollTop = 0;
  });
  closeContext.addEventListener("click", () => contextDialog.close());
  contextDialog.addEventListener("close", () => {
    context.append(contextContent);
    if (opened && !context.hidden) {
      expandContext.focus({ preventScroll: true });
      panel.scrollTop = contextScroll;
    }
  });

  function selectTab(showContext) {
    roleSettings.close();
    rosterTab.setAttribute("aria-pressed", String(!showContext));
    contextTab.setAttribute("aria-pressed", String(showContext));
    $("team-roster-view").hidden = showContext;
    context.hidden = !showContext;
    expandContext.hidden = !showContext;
  }
  rosterTab.addEventListener("click", () => selectTab(false));
  contextTab.addEventListener("click", () => selectTab(true));
  const workspacePath = $("team-result-workspace"), copyWorkspace = $("team-copy-workspace"), copyStatus = $("team-workspace-copy-status");
  for (const button of [resultButton, applyButton, copyWorkspace]) setTooltip(button, button.getAttribute("aria-label"));
  copyWorkspace.addEventListener("click", async () => {
    const path = workspacePath.textContent;
    if (!path) return;
    let message;
    try {
      await window.navigator.clipboard.writeText(path);
      message = "Workspace path copied.";
    } catch {
      message = "Could not copy the workspace path. Select it to copy manually.";
    }
    if (workspacePath.textContent === path) copyStatus.textContent = message;
  });
  resultButton.addEventListener("click", () => {
    if (resultButton.hidden) return;
    setView(undefined, true);
    $("team-result-title").focus();
  });
  applyButton.addEventListener("click", () => {
    if (applyButton.hidden || applyInFlight || !snapshot?.applyToken) return;
    const dialog = $("team-apply-dialog");
    dialog.dataset.taskId = snapshot.taskId;
    dialog.dataset.round = String(snapshot.round);
    dialog.dataset.token = snapshot.applyToken;
    $("team-apply-status").textContent = "";
    $("team-apply-confirm").disabled = false;
    dialog.showModal();
    $("team-apply-cancel").focus();
  });
  $("team-apply-cancel").addEventListener("click", () => $("team-apply-dialog").close());
  $("team-apply-confirm").addEventListener("click", async () => {
    const dialog = $("team-apply-dialog"), confirm = $("team-apply-confirm");
    if (applyInFlight) return;
    const taskId = dialog.dataset.taskId, round = Number(dialog.dataset.round), applyToken = dialog.dataset.token;
    if (!snapshot || applyButton.hidden || snapshot.phase !== "done" || taskId !== snapshot.taskId || round !== snapshot.round || applyToken !== snapshot.applyToken) {
      $("team-apply-status").textContent = "This confirmation is stale. Close it and review the current result.";
      return;
    }
    applyInFlight = true; confirm.disabled = true; applyButton.disabled = true;
    $("team-apply-status").textContent = "Applying reviewed changes…";
    try {
      await api("/api/team", { action: "apply", taskId, round, applyToken });
      $("team-apply-status").textContent = "Applied to the original checkout, unstaged.";
      await refresh(true);
      window.setTimeout(() => { if (dialog.open) dialog.close(); }, 900);
    } catch (error) {
      $("team-apply-status").textContent = `${error.message} Your review is still available; refresh and review before retrying.`;
      confirm.disabled = false;
      await refresh(true);
    } finally {
      applyInFlight = false;
      render();
    }
  });

  function togglePanel(open) {
    opened = open;
    const label = open ? "Hide Teams" : "Open Teams";
    viewToggle.setAttribute("aria-expanded", String(open));
    viewToggle.setAttribute("aria-label", label);
    setTooltip(viewToggle, label);
    if (!open) {
      if (contextDialog.open) contextDialog.close();
      if (snapshot?.phase === "done") composingFeedback = false;
      roleSettings.close();
      setView(undefined);
    }
    render();
    if (!setup.hidden) form.focus();
  }
  viewToggle.addEventListener("click", () => {
    togglePanel(!opened);
    if (opened) void refresh();
  });

  function card(id, name) {
    if (cards.has(id)) return cards.get(id);
    const wrapper = document.createElement("div");
    wrapper.className = id === "lead" ? "team-agent-wrap team-lead-wrap" : "team-agent-wrap";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary team-card";
    button.innerHTML = teamPet(id); // Sprite markup is generated only from local constants.
    const title = document.createElement("strong");
    title.textContent = name;
    const state = document.createElement("span");
    state.className = "team-card-state";
    button.append(title, state);
    button.addEventListener("click", () => {
      if (id === "lead") { backToMain(); return; }
      setView(id);
      transcript.focus({ preventScroll: true });
    });
    wrapper.append(button);
    if (id === "lead") wrapper.append(stop);
    else roleSettings.attach(wrapper, id, name);
    cards.set(id, button);
    button.dataset.role = id;
    roles.append(wrapper);
    return button;
  }

  function syncSetup() {
    const phase = snapshot?.phase;
    const visible = opened && !saved;
    const disposed = phase === "stopped" && Boolean(snapshot.disposition);
    const show = visible && (phase === "starting" || (phase === "idle" && !disposed) || (phase === "done" && composingFeedback) || (disposed && newTaskSetup));
    const hasResult = ["done", "finishing", "stopped"].includes(phase) && !!snapshot.result &&
      (snapshot.verification?.status === "verified" || (snapshot.acceptanceChecks === undefined && snapshot.verification === undefined));
    const showResult = visible && hasResult && showingResult && !show;
    const changed = setup.hidden === show || resultView.hidden === showResult;
    const restoreFocus = !setup.hidden && !show && !saved && setup.contains(document.activeElement);
    setup.hidden = !show;
    resultView.hidden = !showResult;
    panel.hidden = !visible;
    resultButton.hidden = !hasResult;
    newTaskButton.hidden = !(disposed && snapshot.canStart);
    newTaskButton.disabled = pending || disconnected;
    applyButton.hidden = !(hasResult && phase === "done" && snapshot.applyToken);
    applyButton.disabled = pending || applyInFlight;
    if (changed) onViewChange();
    if (restoreFocus) {
      if (visible && phase === "active") focusMain();
      else viewToggle.focus();
    }
    renderRoleSettings();
    cancelStart.hidden = phase !== "starting";
    cancelStart.disabled = pending;
    form.render({
      locked: pending || (phase === "done" && !composingFeedback) || (disposed && !newTaskSetup),
      preparing: phase === "starting",
      feedback: composingFeedback,
      problem: actionError || snapshot?.issue,
    });
    syncDirection();
  }

  function render() {
    if (!snapshot) return;
    const { phase, round, maxRounds, issue, workspace, result, messages, mainChatManaged, disposition, feedback, acceptanceChecks, verification, includeProductOwner } = snapshot;
    const planningBlocked = phase === "active" && snapshot.roles.some(({ id, status }) => id === "testLead" && status === "paused") &&
      acceptanceChecks?.some(({ disposition }) => disposition === "unsupported");
    const checkStatus = verificationLabels[verification?.status ?? (planningBlocked ? "planning-blocked" : acceptanceChecks?.length ? "planned" : "")];
    const disposedTask = phase === "stopped" && Boolean(disposition);
    const requirement = snapshot.brief ?? "";
    const firstLine = requirement.split("\n").find((line) => line.trim())?.trim().replace(/^[-*#]+\s+/, "") ?? "";
    const title = firstLine.length > 88 ? `${firstLine.slice(0, 87)}…` : firstLine;
    const workingRole = snapshot.roles.find(({ status }) => status === "working");
    const progress = phase === "done" ? (verification ? "Verified · awaiting your decision" : "Reviewed · awaiting your decision") : phase === "finishing" ? "Applying reviewed result" : phase === "stopped" ?
      (disposition === "applied" ? "Applied · team stopped" : disposition === "discarded" ? "Not applied · team stopped" : "Stopped") :
      phase === "active" && verification ? checkStatus ?? "Paused · see Main chat" :
      snapshot.roles.some(({ status }) => status === "paused") ? "Paused · see Main chat" :
      workingRole ? `${workingRole.name} working` : "Preparing";
    const roundLabel = `Round ${round}${maxRounds ? ` of ${maxRounds}` : ""}`;
    $("team-task-progress").textContent = phase === "idle" ? "Not started" : `${progress} · ${roundLabel}`;
    renderContext(requirement || (round ? "Requirement supplied as attachments." : "No requirement sent yet."),
      snapshot.taskBrief, Array.isArray(snapshot.plannedChanges) ? snapshot.plannedChanges : [], feedback);
    const shapingMode = $("team-shaping-mode");
    shapingMode.hidden = !round || typeof includeProductOwner !== "boolean";
    shapingMode.textContent = includeProductOwner ? "Product Owner shaping included" : "Default team · Product Owner shaping off";
    renderVerification(acceptanceChecks, verification, checkStatus);
    $("team-task-checks-approval").hidden = !(mainChatManaged && phase === "active" && verification?.status === "awaiting");
    if (mainChatManaged) {
      feedbackButton.setAttribute("aria-label", "Discuss the result in Main chat");
      setTooltip(feedbackButton, "Discuss the result in Main chat");
    }
    if (!displayedTaskId) displayedTaskId = snapshot.taskId;
    if (snapshot.taskId && snapshot.taskId !== displayedTaskId && phase !== "starting" && phase !== "idle") {
      displayedTaskId = snapshot.taskId;
      displayedRound = 0;
      composingFeedback = newTaskSetup = showingResult = false;
      drafts.clear();
      selected = undefined;
      selection++;
      snapshot = { ...snapshot, messages: undefined };
      transcriptRole = undefined;
      renderedMessages = [];
      transcript.replaceChildren();
      $("team-conversation").hidden = true;
      $("team-workspace").hidden = true;
      $("team-paths").textContent = "";
      input.value = "";
      form.reset();
      resultViewer.reset?.();
      if ($("team-apply-dialog").open) $("team-apply-dialog").close();
      syncSetup();
      onViewChange();
    }
    if (round > displayedRound) {
      displayedRound = round;
      composingFeedback = false;
      if (!disposedTask) form.reset();
    }
    syncSetup();
    if (result) {
      $("team-round").textContent = `${progress} · ${roundLabel}`;
      $("team-result-title").textContent = title || "Team result";
      $("team-result-note").textContent = disposition === "applied" ? "Applied to the original checkout, unstaged." : disposition === "discarded" ? "The reviewed result was discarded; the original checkout was not changed." : phase === "stopped" ? "The team workspace was retained; nothing was applied." :
        phase === "done" && verification && !snapshot.applyToken ? "The acceptance checks passed, but Apply is unavailable without a complete checked patch. See Main chat. Nothing has been applied." :
        round >= maxRounds ? "Round limit reached. Review in Main chat, then apply here or in Main chat, or discard the result." :
          "See Main chat for the review and recommendation. Apply here or in Main chat, or discard. Nothing has been applied.";
      const path = workspace?.cwd ?? "";
      if (workspacePath.textContent !== path) {
        workspacePath.textContent = path;
        copyStatus.textContent = "";
      }
      copyWorkspace.disabled = !path;
      resultViewer.render(result);
    }
    const waiting = snapshot.roles.filter(({ status }) => status === "paused").length;
    const attention = !waiting ? "" : mainChatManaged ? "Blocked · see Main chat" : `${waiting} ${waiting === 1 ? "role needs" : "roles need"} your input`;
    const roleLabel = (status) => status === "paused" && mainChatManaged ? "Paused" : labels[status];
    if ($("team-attention").textContent !== attention) $("team-attention").textContent = attention;
    $("team-attention-dot").hidden = !waiting;
    const freshSetup = phase === "idle" || (newTaskSetup && (phase === "stopped" || phase === "starting"));
    const preStart = freshSetup || phase === "starting";
    roles.hidden = false;
    stop.hidden = phase !== "active";
    stop.setAttribute("aria-label", "Discard unfinished team task");
    setTooltip(stop, "Discard unfinished team task and retain its workspace");
    feedbackButton.hidden = phase !== "done" || round >= maxRounds;
    newTaskButton.hidden = !(phase === "stopped" && Boolean(disposition) && snapshot.canStart);
    $("team-status").textContent = actionError || issue || (phase === "stopped" ? (disposition === "applied" ? "Applied. The workspace was retained." : disposition === "discarded" ? "Discarded. The workspace was retained." : "Team stopped. The workspace was retained.") : "");
    if (workspace && $("team-workspace").hidden) {
      $("team-workspace").hidden = false;
      $("team-paths").textContent = workspace.cwd;
    }
    const lead = card("lead", "Main conversation");
    lead.disabled = preStart;
    lead.setAttribute("aria-current", String(!preStart && !selected && !showingResult));
    for (const role of snapshot.roles) {
      const button = card(role.id, role.name);
      const inactive = role.id === "po" && freshSetup && typeof role.active === "boolean"
        ? !form.includesProductOwner() : role.active === false;
      const wrapper = button.parentElement;
      if (inactive && !wrapper.hidden && wrapper.contains(document.activeElement)) roleSettings.close();
      wrapper.hidden = button.hidden = inactive;
      button.disabled = preStart || inactive;
      button.setAttribute("aria-current", String(!button.disabled && role.id === selected));
      button.dataset.state = preStart ? "not-started" : role.status;
      button.querySelector(".team-card-state").textContent = preStart ? "Not started"
        : (role.id === "testLead" && checkStatus && (verification || role.status === "done") ? checkStatus : roleLabel(role.status));
    }
    renderRoleSettings();
    const role = snapshot.roles.find(({ id }) => id === selected);
    if (!role) return;
    $("team-role-title").textContent = `${role.name} · ${cards.get(role.id).querySelector(".team-card-state").textContent}`;
    direction.hidden = mainChatManaged || role.status !== "paused";
    const blocker = $("team-blocker-note");
    const showBlocker = role.status === "paused" && role.report && !messages?.some(({ who, text }) => who === "Agent" && text === role.report);
    blocker.hidden = !showBlocker;
    blocker.textContent = showBlocker ? role.report : "";
    syncDirection();
    if (transcriptRole !== role.id) {
      transcriptRole = role.id;
      transcript.replaceChildren();
      renderedMessages = [];
    }
    if (!messages) return;
    const follow = !renderedMessages.length || transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 40;
    if (renderedMessages.length > messages.length || renderedMessages.some((old, i) => old.who !== messages[i]?.who || old.text !== messages[i]?.text)) {
      transcript.replaceChildren();
      renderedMessages = [];
    }
    for (const { who, text } of messages.slice(renderedMessages.length)) {
      const row = document.createElement("section");
      const label = document.createElement("strong");
      const body = document.createElement("p");
      label.textContent = who;
      body.textContent = text;
      row.append(label, body);
      transcript.append(row);
    }
    renderedMessages = messages;
    if (follow) transcript.scrollTop = transcript.scrollHeight;
  }

  let request = 0, refreshing = false;
  async function refresh(force = false) {
    if (unavailable || saved || (!force && (pending || refreshing))) return;
    refreshing = true;
    const version = selection, sequence = ++request;
    const current = () => sequence === request && version === selection && !saved;
    const query = new URLSearchParams();
    if (selected) query.set("role", selected);
    if (!force && snapshot) query.set("revision", snapshot.revision);
    try {
      const result = await api(`/api/team?${query}`);
      if (!current()) return;
      const reconnecting = disconnected;
      supported = true;
      disconnected = false;
      viewToggle.hidden = false;
      if (result.roles) snapshot = result;
      if (!savingAutoDelegate) autoDelegate = result.autoDelegate;
      updateAutoDelegate();
      if (result.roles || reconnecting) render();
    } catch (error) {
      if (!current()) return;
      disconnected = true;
      unavailable = [401, 404, 410].includes(error.status);
      updateAutoDelegate();
      render();
    } finally {
      if (sequence === request) refreshing = false;
    }
  }

  async function act(body, button, accepted) {
    if (pending) return;
    pending = true;
    if (button) button.disabled = true;
    actionError = "";
    form.clearFileError();
    syncSetup();
    try {
      await api("/api/team", body);
      accepted?.();
    } catch (error) {
      actionError = error.message;
    } finally {
      pending = false;
      if (button) button.disabled = false;
      render();
      await refresh(true);
    }
  }
  newTaskButton.addEventListener("click", () => {
    if (newTaskButton.hidden || !snapshot?.canStart) return;
    newTaskSetup = true;
    composingFeedback = false;
    setView(undefined);
    actionError = "";
    form.reset();
    form.configure({
      title: "A new team task",
      description: "Start an independent task. The previous result and workspace remain retained.",
      placeholder: "Describe the task and what a good result looks like…",
      action: "Start new task",
    });
    render();
    form.focus();
  });
  feedbackButton.addEventListener("click", () => {
    if (snapshot?.mainChatManaged) { backToMain(); return; }
    if (snapshot?.phase !== "done" || snapshot.round >= snapshot.maxRounds) return;
    composingFeedback = true;
    newTaskSetup = false;
    actionError = "";
    form.clearFileError();
    form.configure({
      title: "Feedback for the team",
      description: "The same roles will continue from the latest changes in the shared workspace.",
      placeholder: "What should change in this result?",
      action: "Send feedback",
    });
    syncSetup();
    form.focus();
  });
  function syncDirection() {
    const role = snapshot?.roles.find(({ id }) => id === selected);
    input.readOnly = pending || role?.status !== "paused";
    resume.disabled = pending || role?.status !== "paused" || !input.value.trim();
  }
  input.addEventListener("input", syncDirection);
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat && !resume.disabled) direction.requestSubmit();
  });
  direction.addEventListener("submit", (event) => {
    event.preventDefault();
    const id = selected;
    const role = snapshot?.roles.find((role) => role.id === id);
    if (!role || role.status !== "paused") return;
    const text = input.value;
    if (!text.trim()) return;
    const taskId = snapshot?.taskId;
    void act({ action: "resume", taskId, role: id, pause: role.pause, direction: text }, resume, () => {
      if (selected === id && input.value === text) input.value = "";
      if (drafts.get(id) === text) drafts.delete(id);
    });
  });
  stop.addEventListener("click", () => {
    if (snapshot?.taskId) void act({ action: "stop", taskId: snapshot.taskId }, stop);
  });
  cancelStart.addEventListener("click", () => {
    if (snapshot && snapshot.phase === "starting") void act({ action: "cancel-start", attemptGeneration: snapshot.taskGeneration }, cancelStart, () => {
      newTaskSetup = false;
    });
  });

  return {
    refresh,
    refreshIfChanged(revision) {
      if (revision === undefined || revision !== snapshot?.revision || disconnected) void refresh();
    },
    viewingTeam: () => Boolean(selected) || !setup.hidden || !resultView.hidden,
    hasDraft: () => ((["idle", "starting", "done"].includes(snapshot?.phase) || (snapshot?.phase === "stopped" && newTaskSetup)) && form.hasDraft()) || Boolean(input.value.trim()) || [...drafts.values()].some((draft) => draft.trim()),
    setSavedView(value) {
      if (saved === value) return;
      saved = value;
      updateAutoDelegate();
      if (saved) {
        viewToggle.hidden = true;
        togglePanel(false);
      } else {
        viewToggle.hidden = !supported;
        void refresh(true);
      }
      syncSetup();
    },
  };
}
