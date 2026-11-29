import { teamPet } from "./team-pets.js";
import { mountTeamRoleSettings } from "./team-role-settings.js";

const labels = { queued: "Queued", working: "Working", paused: "Needs you", done: "Done", stopped: "Stopped" };

export function mountAgentTeam(window, { api, attachmentUi, onViewChange, focusMain = () => {}, status = () => {}, setTooltip = (target, text) => { target.title = text; } }) {
  const { document } = window;
  const $ = (id) => document.getElementById(id);
  const panel = $("team-panel"), viewToggle = $("team-view-toggle"), autoDelegateToggle = $("team-auto-delegate");
  const rosterTab = $("team-roster-tab"), contextTab = $("team-context-tab");
  const roles = $("team-roles"), transcript = $("team-transcript");
  const setup = $("team-setup"), start = $("team-start"), submit = $("team-submit"), pick = $("team-attach"), files = $("team-files");
  const direction = $("team-direction"), stop = $("team-stop"), cancelStart = $("team-cancel-start");
  const brief = $("team-brief"), input = $("team-input"), resume = $("team-resume");
  const attachmentList = $("team-attachments"), resultView = $("team-result");
  const feedbackButton = $("team-feedback"), resultButton = $("team-open-result"), applyButton = $("team-apply-result");
  let composingFeedback = false, showingResult = false, displayedRound = 0, selectedFileKey = "", applyInFlight = false;
  let attachments = [], readingFiles = false, fileError = "";
  const cards = new Map(), drafts = new Map();
  let selected, saved = false, opened = false, supported = false, disconnected = false, unavailable = false;
  let snapshot, pending = false, actionError = "", selection = 0;
  let autoDelegate, savingAutoDelegate = false;
  let transcriptRole, renderedMessages = [];
  const planSection = $("team-planned-changes"), planList = $("team-planned-changes-list");
  let renderedContext;
  const roleSettings = mountTeamRoleSettings(window, {
    save(role, settings, button) {
      if (pending || disconnected || snapshot?.phase !== "idle") return;
      return act({ action: "settings", role, settings }, button);
    },
  });

  function renderRoleSettings() {
    if (!snapshot) return;
    const { roles, settings, modelChoices, phase } = snapshot;
    roleSettings.render({ roles, settings, modelChoices, phase, pending, disconnected, actionError });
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

  function updateAutoDelegate() {
    if (!autoDelegateToggle) return;
    autoDelegateToggle.hidden = saved || typeof autoDelegate !== "boolean";
    autoDelegateToggle.disabled = savingAutoDelegate || disconnected || snapshot?.phase !== "idle";
    autoDelegateToggle.setAttribute("aria-checked", String(autoDelegate === true));
    setTooltip(autoDelegateToggle, autoDelegate ? "Auto-delegate to Teams is on. Main chat can start Teams when a request benefits from multiple roles." :
      "Auto-delegate to Teams is off. Ask Main chat to delegate and review the brief before it starts.");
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

  function selectTab(context) {
    roleSettings.close();
    rosterTab.setAttribute("aria-pressed", String(!context));
    contextTab.setAttribute("aria-pressed", String(context));
    $("team-roster-view").hidden = context;
    $("team-context").hidden = !context;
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
    dialog.dataset.round = String(snapshot.round);
    dialog.dataset.token = snapshot.applyToken;
    $("team-apply-status").textContent = "";
    $("team-apply-confirm").disabled = false;
    dialog.showModal();
    $("team-apply-cancel").focus();
  });
  $("team-apply-cancel").addEventListener("click", () => $("team-apply-dialog").close());
  $("team-result-files").addEventListener("keydown", (event) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const options = [...$("team-result-files").querySelectorAll('[role="option"]')];
    if (!options.length) return;
    event.preventDefault();
    const current = options.indexOf(document.activeElement);
    const index = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1 :
      Math.max(0, Math.min(options.length - 1, (current < 0 ? 0 : current) + (event.key === "ArrowDown" ? 1 : -1)));
    options[index].click();
  });
  $("team-apply-confirm").addEventListener("click", async () => {
    const dialog = $("team-apply-dialog"), confirm = $("team-apply-confirm");
    if (applyInFlight) return;
    const round = Number(dialog.dataset.round), applyToken = dialog.dataset.token;
    if (!snapshot || snapshot.phase !== "done" || round !== snapshot.round || applyToken !== snapshot.applyToken) {
      $("team-apply-status").textContent = "This confirmation is stale. Close it and review the current result.";
      return;
    }
    applyInFlight = true; confirm.disabled = true; applyButton.disabled = true;
    $("team-apply-status").textContent = "Applying reviewed changes…";
    try {
      await api("/api/team", { action: "apply", round, applyToken });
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
      if (snapshot?.phase === "done") composingFeedback = false;
      roleSettings.close();
      setView(undefined);
    }
    render();
    if (!setup.hidden) brief.focus();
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
    const show = visible && (phase === "idle" || phase === "starting" || (phase === "done" && composingFeedback));
    const hasResult = ["done", "finishing", "stopped"].includes(phase) && !!snapshot.result;
    const showResult = visible && hasResult && showingResult && !show;
    const changed = setup.hidden === show || resultView.hidden === showResult;
    const restoreFocus = !setup.hidden && !show && !saved && setup.contains(document.activeElement);
    setup.hidden = !show;
    resultView.hidden = !showResult;
    panel.hidden = !visible;
    resultButton.hidden = !hasResult;
    applyButton.hidden = !(phase === "done" && snapshot.applyToken);
    applyButton.disabled = pending || applyInFlight;
    if (changed) onViewChange();
    if (restoreFocus) {
      if (visible && phase === "active") focusMain();
      else viewToggle.focus();
    }
    const locked = pending || phase === "starting" || readingFiles;
    renderRoleSettings();
    brief.readOnly = locked;
    pick.disabled = files.disabled = locked;
    cancelStart.hidden = phase !== "starting";
    cancelStart.disabled = pending;
    submit.hidden = !cancelStart.hidden;
    submit.disabled = locked || (!brief.value.trim() && !attachments.length);
    for (const button of attachmentList.querySelectorAll("button")) button.disabled = locked;
    const problem = actionError || snapshot?.issue || fileError;
    const status = $("team-setup-status");
    status.textContent = problem || (phase === "starting" ? "Preparing the shared workspace…" : readingFiles ? "Reading files…" : "");
    status.classList.toggle("error", Boolean(problem));
    syncDirection();
  }

  function renderAttachments() {
    attachmentUi.renderAttachmentList(attachmentList, attachments, (index) => {
      attachments.splice(index, 1);
      renderAttachments();
    });
    syncSetup();
  }
  async function addFiles(selected) {
    if (!selected.length || pick.disabled) return;
    readingFiles = true;
    actionError = fileError = "";
    syncSetup();
    try {
      attachments.push(...await attachmentUi.readAttachments(selected, attachments));
      renderAttachments();
    } catch (error) {
      fileError = error.message;
    } finally {
      readingFiles = false;
      syncSetup();
    }
  }
  pick.addEventListener("click", () => files.click());
  files.addEventListener("change", () => {
    const selected = Array.from(files.files);
    files.value = "";
    void addFiles(selected);
  });
  brief.addEventListener("input", syncSetup);
  brief.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat && !submit.disabled) start.requestSubmit(submit);
  });
  brief.addEventListener("paste", (event) => {
    const selected = Array.from(event.clipboardData?.files ?? []);
    if (!selected.length) return;
    event.preventDefault();
    void addFiles(selected);
  });
  start.addEventListener("dragover", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = pick.disabled ? "none" : "copy";
  });
  start.addEventListener("drop", (event) => {
    const selected = Array.from(event.dataTransfer?.files ?? []);
    if (!selected.length && !event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    void addFiles(selected);
  });

  function renderFileDiff(result) {
    const list = $("team-result-files"), pane = $("team-result-diff"), heading = $("team-diff-heading");
    // Only backend-verified character ranges may associate a file with patch text.
    const source = String(result.diff || "");
    const entries = Array.isArray(result.changedFiles) ? result.changedFiles.map((file) => {
      const start = file.start, end = file.end;
      const hasRange = Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= source.length;
      return { key: String(file.key), path: String(file.path), status: String(file.status || "M"), patch: hasRange ? source.slice(start, end) : "" };
    }) : [];
    const count = entries.length;
    $("team-result-file-count").textContent = count ? (result.truncated ? `${count} shown` : `${count} ${count === 1 ? "file" : "files"}`) : "";
    if (!entries.some(({ key }) => key === selectedFileKey)) selectedFileKey = entries[0]?.key || "";
    list.replaceChildren();
    list.hidden = !count;
    for (const file of entries) {
      const button = document.createElement("button");
      button.type = "button"; button.className = "team-file-button"; button.setAttribute("role", "option");
      button.setAttribute("aria-selected", String(file.key === selectedFileKey));
      const status = file.status === "?" ? "A" : file.status;
      const label = { A: "Added", M: "Modified", D: "Deleted", R: "Renamed", C: "Copied", T: "Type changed" }[status];
      if (label) button.setAttribute("aria-label", `${label}: ${file.path}`);
      const badge = document.createElement("span"), path = document.createElement("span");
      badge.className = "team-file-status";
      badge.dataset.status = status;
      badge.textContent = status;
      path.textContent = file.path;
      button.append(badge, " ", path);
      button.addEventListener("click", () => {
        selectedFileKey = file.key;
        renderFileDiff(result);
        list.querySelector('[aria-selected="true"]')?.focus({ preventScroll: true });
      });
      list.append(button);
    }
    const selected = entries.find(({ key }) => key === selectedFileKey);
    heading.textContent = selected ? selected.path : "File diff";
    pane.replaceChildren();
    if (!entries.length) {
      pane.textContent = result.files ? "Changed-file metadata is unavailable for this result; no file diff can be safely associated." : "No changes to display.";
      return;
    }
    if (!selected?.patch || /^(?:Binary files .* differ|GIT binary patch)$/m.test(selected.patch)) {
      pane.textContent = "No displayable text patch is available for this file (it may be binary or outside the preview).";
      return;
    }
    const lines = document.createElement("div");
    lines.className = "team-diff-lines";
    let oldLine = 0, newLine = 0, inHunk = false;
    for (let line of selected.patch.replace(/\n$/, "").split("\n")) {
      if (line.startsWith("@@")) {
        const match = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        if (!match) { inHunk = false; continue; }
        oldLine = Number(match[1]); newLine = Number(match[2]); inHunk = true;
        const row = document.createElement("div"); row.className = "team-diff-hunk"; row.textContent = line; lines.append(row); continue;
      }
      if (!inHunk || /^\\ /.test(line)) continue;
      const row = document.createElement("div"), oldNo = document.createElement("span"), newNo = document.createElement("span"), mark = document.createElement("span"), text = document.createElement("span");
      row.className = "team-diff-line";
      let kind = "context";
      if (line.startsWith("+")) { kind = "add"; newNo.textContent = String(newLine++); mark.textContent = "+"; text.textContent = line.slice(1); }
      else if (line.startsWith("-")) { kind = "remove"; oldNo.textContent = String(oldLine++); mark.textContent = "−"; text.textContent = line.slice(1); }
      else { if (line.startsWith(" ")) line = line.slice(1); oldNo.textContent = String(oldLine++); newNo.textContent = String(newLine++); text.textContent = line; }
      row.classList.add(`team-diff-${kind}`); oldNo.className = "team-diff-number"; newNo.className = "team-diff-number"; mark.className = "team-diff-marker"; text.className = "team-diff-text";
      row.append(oldNo, newNo, mark, text); lines.append(row);
    }
    if (lines.childElementCount) pane.append(lines);
    else pane.textContent = "No text diff is available for this file (metadata-only change).";
  }

  function render() {
    if (!snapshot) return;
    const { phase, round, maxRounds, issue, workspace, result, messages, mainChatManaged, disposition, feedback } = snapshot;
    const requirement = snapshot.brief ?? "";
    const firstLine = requirement.split("\n").find((line) => line.trim())?.trim().replace(/^[-*#]+\s+/, "") ?? "";
    const title = firstLine.length > 88 ? `${firstLine.slice(0, 87)}…` : firstLine;
    const workingRole = snapshot.roles.find(({ status }) => status === "working");
    const progress = phase === "done" ? "Reviewed · awaiting your decision" : phase === "finishing" ? "Applying reviewed result" : phase === "stopped" ?
      (disposition === "applied" ? "Applied · team stopped" : disposition === "discarded" ? "Not applied · team stopped" : "Stopped") :
      snapshot.roles.some(({ status }) => status === "paused") ? "Paused · see Main chat" :
      workingRole ? `${workingRole.name} working` : "Preparing";
    const roundLabel = `Round ${round}${maxRounds ? ` of ${maxRounds}` : ""}`;
    $("team-task-progress").textContent = phase === "idle" ? "Not started" : `${progress} · ${roundLabel}`;
    renderContext(requirement || (round ? "Requirement supplied as attachments." : "No requirement sent yet."),
      snapshot.taskBrief, Array.isArray(snapshot.plannedChanges) ? snapshot.plannedChanges : [], feedback);
    if (mainChatManaged) {
      feedbackButton.setAttribute("aria-label", "Discuss the result in Main chat");
      setTooltip(feedbackButton, "Discuss the result in Main chat");
    }
    if (round > displayedRound) {
      displayedRound = round;
      composingFeedback = showingResult = false;
      brief.value = "";
      attachments = [];
      renderAttachments();
    }
    syncSetup();
    if (result) {
      $("team-round").textContent = `${progress} · ${roundLabel}`;
      $("team-result-title").textContent = title || "Team result";
      $("team-result-note").textContent = disposition === "applied" ? "Applied to the original checkout, unstaged." : disposition === "discarded" ? "The reviewed result was discarded; the original checkout was not changed." : phase === "stopped" ? "The team workspace was retained; nothing was applied." :
        round >= maxRounds ? "Round limit reached. Review in Main chat, then apply here or in Main chat, or discard the result." :
          "See Main chat for the review and recommendation. Apply here or in Main chat, or discard. Nothing has been applied.";
      const path = workspace?.cwd ?? "";
      if (workspacePath.textContent !== path) {
        workspacePath.textContent = path;
        copyStatus.textContent = "";
      }
      copyWorkspace.disabled = !path;
      renderFileDiff(result);
      $("team-result-truncated").hidden = !result.truncated;
      applyButton.hidden = !(phase === "done" && snapshot.applyToken);
      applyButton.disabled = pending || applyInFlight;
    }
    const waiting = snapshot.roles.filter(({ status }) => status === "paused").length;
    const attention = !waiting ? "" : mainChatManaged ? "Blocked · see Main chat" : `${waiting} ${waiting === 1 ? "role needs" : "roles need"} your input`;
    const roleLabel = (status) => status === "paused" && mainChatManaged ? "Paused" : labels[status];
    if ($("team-attention").textContent !== attention) $("team-attention").textContent = attention;
    $("team-attention-dot").hidden = !waiting;
    const preStart = phase === "idle" || phase === "starting";
    roles.hidden = false;
    stop.hidden = phase !== "active";
    $("team-status").textContent = actionError || issue || (phase === "stopped" ? "Team stopped. The workspace was retained." : "");
    if (workspace && $("team-workspace").hidden) {
      $("team-workspace").hidden = false;
      $("team-paths").textContent = workspace.cwd;
    }
    const lead = card("lead", "Main conversation");
    lead.disabled = preStart;
    lead.setAttribute("aria-current", String(!preStart && !selected && !showingResult));
    for (const role of snapshot.roles) {
      const button = card(role.id, role.name);
      button.disabled = preStart;
      button.setAttribute("aria-current", String(!preStart && role.id === selected));
      button.dataset.state = preStart ? "not-started" : role.status;
      button.querySelector(".team-card-state").textContent = preStart ? "Not started" : roleLabel(role.status);
    }
    renderRoleSettings();
    const role = snapshot.roles.find(({ id }) => id === selected);
    if (!role) return;
    $("team-role-title").textContent = `${role.name} · ${roleLabel(role.status)}`;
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
    pending = button.disabled = true;
    actionError = fileError = "";
    syncSetup();
    try {
      await api("/api/team", body);
      accepted?.();
    } catch (error) {
      actionError = error.message;
    } finally {
      pending = button.disabled = false;
      render();
      await refresh(true);
    }
  }
  start.addEventListener("submit", (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    void act({ action: composingFeedback ? "feedback" : "start", brief: brief.value, ...(attachments.length ? { attachments } : {}) }, submit);
  });
  feedbackButton.addEventListener("click", () => {
    if (snapshot?.mainChatManaged) { backToMain(); return; }
    if (snapshot?.phase !== "done" || snapshot.round >= snapshot.maxRounds) return;
    composingFeedback = true;
    actionError = fileError = "";
    $("team-setup-title").textContent = "Feedback for the team";
    $("team-setup-description").textContent = "The same roles will continue from the latest changes in the shared workspace.";
    brief.placeholder = "What should change in this result?";
    submit.setAttribute("aria-label", "Send feedback");
    setTooltip(submit, "Send feedback");
    syncSetup();
    brief.focus();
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
    void act({ action: "resume", role: id, pause: role.pause, direction: text }, resume, () => {
      if (selected === id && input.value === text) input.value = "";
      if (drafts.get(id) === text) drafts.delete(id);
    });
  });
  for (const button of [stop, cancelStart]) button.addEventListener("click", () => void act({ action: "stop" }, button));

  return {
    refresh,
    refreshIfChanged(revision) {
      if (revision === undefined || revision !== snapshot?.revision || disconnected) void refresh();
    },
    viewingTeam: () => Boolean(selected) || !setup.hidden || !resultView.hidden,
    hasDraft: () => (["idle", "starting", "done"].includes(snapshot?.phase) && Boolean(brief.value.trim() || attachments.length || readingFiles)) || Boolean(input.value.trim()) || [...drafts.values()].some((draft) => draft.trim()),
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
