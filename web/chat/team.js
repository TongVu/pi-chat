import { teamPet } from "./team-pets.js";
import { mountTeamResultViewer } from "./team-result-viewer.js";
import { mountTeamRoleSettings } from "./team-role-settings.js";

const labels = { queued: "Queued", working: "Working", paused: "Paused", done: "Done", stopped: "Stopped" };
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
const repairStopLabels = { budget: "round budget exhausted", "no-progress": "two consecutive attempts without meaningful progress" };

function repairStatus(repair, paused) {
  if (!repair?.dispatched) return "";
  const stop = repairStopLabels[repair.stop];
  const title = stop ? `Automatic dispatches stopped: ${stop}` : "Automatic repair and recovery";
  return [
    `${title} (${repair.dispatched}/${repair.limit} dispatched; no-progress streak ${repair.noProgress}).`,
    paused && `Last meaningful result: ${repair.lastMeaningful ?? "none"}.`,
    paused && repair.pending && `Last pending operation: ${repair.pending}.`,
  ].filter(Boolean).join(" ");
}

export function mountAgentTeam(window, { api, hasTeam = true, viewShortcut, onViewChange, focusMain = () => {}, status = () => {}, setTooltip = (target, text) => { target.title = text; } }) {
  const { document } = window;
  const $ = (id) => document.getElementById(id);
  const panel = $("team-panel"), viewToggle = $("team-view-toggle"), autoDelegateToggle = $("team-auto-delegate");
  const rosterTab = $("team-roster-tab"), contextTab = $("team-context-tab");
  const roles = $("team-roles"), transcript = $("team-transcript");
  const teamMonitor = $("team-monitor"), teamChip = $("agents-team-chip");
  function updateViewTooltip() {
    const label = viewToggle.getAttribute("aria-label");
    setTooltip(viewToggle, viewShortcut ? `${label} (${viewShortcut})` : label);
  }
  updateViewTooltip();
  const roleView = $("team-conversation"), resultView = $("team-result"), approvalView = $("team-approval");
  const choices = [...approvalView.querySelectorAll('input[name="team-approval-decision"]')];
  const stop = $("team-stop"), cancelStart = $("team-cancel-start");
  const notificationToggle = $("team-notifications-toggle"), notificationStatus = $("team-notifications-status");
  const notificationAttachmentStorageKey = "pi-chat:team-notifications:attachment-v1";
  let notificationsEnabled = false, notificationConnected = false, notificationAttachment, notificationWindow, notificationOrigin, notificationNonce, notificationBootstrap, reconnectRecord, notificationReattachInfo, notificationPendingAttachment, notificationIdentityVerified = false;
  let notificationAttempt = 0, notificationReadyChallenge, notificationPendingBlank = false, notificationAttemptTimer;
  try {
    const record = JSON.parse(window.sessionStorage.getItem(notificationAttachmentStorageKey) || "null");
    const origin = new URL(record?.origin);
    if (origin.origin === record.origin && origin.protocol === "http:" && origin.hostname === "127.0.0.1" && origin.port === "49173" && /^[a-f0-9]{36}$/.test(record.attachment || "") && /^[a-f0-9]{64}$/.test(record.preference || "") && typeof record.ticket === "string" && record.ticket.length <= 2048) {
      reconnectRecord = record;
      notificationOrigin = record.origin;
      notificationAttachment = record.attachment;
      notificationPendingAttachment = record.attachment;
    }
    else window.sessionStorage.removeItem(notificationAttachmentStorageKey);
  } catch { try { window.sessionStorage.removeItem(notificationAttachmentStorageKey); } catch {} }
  let notificationState = reconnectRecord ? "Reconnecting to the notification companion; this session’s saved choice is retained." : "Alerts are disconnected until this chat reconnects to the shared notification site. Reconnect restores this session’s choice; new sessions start off.";
  const notificationPermission = () => notificationsEnabled ? "granted" : "default";
  function renderNotificationControl(message) {
    if (notificationConnected && notificationWindow?.closed) invalidateNotification("Alerts disconnected. Reconnect this chat to resume delivery; its session choice is retained.");
    notificationToggle.textContent = notificationConnected ? notificationsEnabled ? "Disable desktop notifications" : "Enable desktop notifications" : notificationAttachment ? "Reconnect desktop notifications" : "Connect desktop notifications";
    notificationToggle.setAttribute("aria-pressed", String(notificationConnected && notificationsEnabled));
    notificationStatus.textContent = message ?? notificationState;
  }
  function saveReconnectRecord(info) {
    reconnectRecord = { origin: info.origin, ticket: info.ticket, attachment: info.attachment, preference: info.preference };
    notificationAttachment = info.attachment;
    notificationIdentityVerified = true;
    try { window.sessionStorage.setItem(notificationAttachmentStorageKey, JSON.stringify(reconnectRecord)); } catch {}
  }
  function clearNotificationAttemptTimer() {
    if (notificationAttemptTimer) window.clearTimeout(notificationAttemptTimer);
    notificationAttemptTimer = undefined;
  }
  function armNotificationAttemptTimeout(attempt, expectedAttachment) {
    clearNotificationAttemptTimer();
    notificationAttemptTimer = window.setTimeout(() => {
      if (attempt !== notificationAttempt || notificationConnected || notificationPendingAttachment !== expectedAttachment) return;
      notificationState = "Notification companion did not connect. Reconnect to retry; Team status remains available.";
      renderNotificationControl();
    }, 10_000);
  }
  function invalidateNotification(message = "Alerts disconnected. Reconnect this chat to resume delivery; its session choice is retained.") {
    notificationAttempt++;
    clearNotificationAttemptTimer();
    if (notificationPendingBlank && notificationWindow && !notificationWindow.closed) notificationWindow.close();
    notificationPendingBlank = false;
    const disconnectAttachment = notificationNonce ?? notificationPendingAttachment;
    if (notificationWindow && !notificationWindow.closed && notificationOrigin && disconnectAttachment) {
      notificationWindow.postMessage({ type: "pi-chat-notification-disconnect", attachment: disconnectAttachment }, notificationOrigin);
    }
    notificationConnected = false;
    notificationNonce = undefined;
    notificationPendingAttachment = undefined;
    notificationReattachInfo = undefined;
    notificationState = message;
    renderNotificationControl();
  }
  function attachMessage(info) {
    if (!notificationWindow || notificationWindow.closed) return;
    notificationPendingAttachment = info.attachment;
    notificationWindow.postMessage({ type: "pi-chat-notification-attach", attachment: info.attachment, preference: info.preference, ticket: info.ticket }, info.origin);
    armNotificationAttemptTimeout(notificationAttempt, info.attachment);
  }
  function reattachMessage(info, challenge, target = notificationWindow) {
    if (!target || target.closed || !reconnectRecord || !challenge) return;
    notificationPendingAttachment = info.attachment;
    notificationReattachInfo = info;
    target.postMessage({ type: "pi-chat-notification-reattach", challenge, fromAttachment: reconnectRecord.attachment, ticket: info.ticket, attachment: info.attachment, preference: info.preference, chatOrigin: window.location.origin }, info.origin);
    armNotificationAttemptTimeout(notificationAttempt, info.attachment);
  }
  function navigateCompanion(target, info, attempt) {
    if (attempt !== notificationAttempt || target.closed) return;
    notificationOrigin = info.origin;
    notificationPendingAttachment = info.attachment;
    notificationNonce = undefined;
    notificationConnected = false;
    saveReconnectRecord(info);
    const targetUrl = new URL("/", info.origin);
    targetUrl.searchParams.set("ticket", info.ticket);
    targetUrl.searchParams.set("attachment", info.attachment);
    targetUrl.searchParams.set("chatOrigin", window.location.origin);
    try { target.location.replace(targetUrl.href); notificationPendingBlank = false; }
    catch { notificationState = "Could not open the shared notification site. Use Reconnect to try again."; renderNotificationControl(); return; }
    notificationState = "Connecting to the shared notification site…";
    armNotificationAttemptTimeout(attempt, info.attachment);
    renderNotificationControl();
  }
  async function connectNotificationsFromGesture() {
    const attempt = ++notificationAttempt;
    clearNotificationAttemptTimer();
    if (notificationConnected && notificationWindow && !notificationWindow.closed && notificationNonce) {
      notificationWindow.postMessage({ type: "pi-chat-notification-disconnect", attachment: notificationNonce }, notificationOrigin);
    }
    notificationConnected = false;
    notificationNonce = undefined;
    notificationPendingAttachment = undefined;
    notificationReattachInfo = undefined;
    const reused = Boolean(notificationWindow && !notificationWindow.closed);
    const popupSuffix = [...window.crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const popupName = `pi-chat-notifications-${popupSuffix}`;
    const target = reused ? notificationWindow : window.open("about:blank", popupName);
    notificationPendingBlank = Boolean(target && !reused);
    if (!target) { notificationState = "Popup blocked. Allow pop-ups for this chat, then use Connect again."; renderNotificationControl(); return; }
    notificationWindow = target;
    notificationState = "Getting a fresh notification attachment…";
    renderNotificationControl();
    try {
      const result = await api("/api/team");
      if (attempt !== notificationAttempt || target.closed) return;
      const info = result.notifications;
      if (!info?.available || !info.origin || !info.ticket || !info.attachment || !info.preference) {
        notificationState = info?.reason || "Shared desktop notifications are unavailable; Team status remains available.";
        if (!reused) target.close();
        notificationPendingBlank = false;
        renderNotificationControl(); return;
      }
      notificationBootstrap = info;
      notificationOrigin = info.origin;
      notificationAttachment = info.attachment;
      notificationPendingAttachment = info.attachment;
      notificationIdentityVerified = true;
      navigateCompanion(target, info, attempt);
    } catch (error) {
      if (attempt !== notificationAttempt) return;
      notificationState = `${error.message || "Could not reconnect."} Try Connect again when chat is available.`;
      if (!reused) target.close();
      notificationPendingBlank = false;
      renderNotificationControl();
    }
  }
  function notificationMessage(event) {
    if (notificationIdentityVerified && reconnectRecord && event.source && (!notificationWindow || event.source === notificationWindow) && event.origin === reconnectRecord.origin && event.data?.type === "pi-chat-notification-ready") {
      notificationReadyChallenge = event.data.challenge;
      if (notificationReattachInfo && event.data.attachment === reconnectRecord.attachment) {
        notificationWindow = event.source;
        notificationOrigin = notificationReattachInfo.origin;
        reattachMessage(notificationReattachInfo, notificationReadyChallenge, notificationWindow);
      } else if (notificationPendingAttachment && event.data.attachment === notificationPendingAttachment && notificationPendingAttachment !== notificationNonce) {
        notificationWindow = event.source;
        attachMessage({ ...notificationBootstrap, attachment: notificationPendingAttachment });
      }
      return;
    }
    if (!notificationWindow || event.source !== notificationWindow || event.origin !== notificationOrigin || event.data?.attachment !== notificationPendingAttachment) return;
    const data = event.data;
    if (data.type === "pi-chat-notification-state") {
      notificationNonce = data.attachment;
      notificationPendingAttachment = data.attachment;
      notificationConnected = data.connected === true;
      notificationsEnabled = data.enabled === true;
      if (notificationConnected) clearNotificationAttemptTimer();
      if (notificationConnected) {
        const info = notificationReattachInfo?.attachment === data.attachment ? notificationReattachInfo : notificationBootstrap?.attachment === data.attachment ? notificationBootstrap : undefined;
        if (info) saveReconnectRecord(info);
        notificationReattachInfo = undefined;
      }
      notificationState = String(data.message || (notificationConnected ? "Connected to the shared notification site." : "Alerts disconnected. Reconnect this chat to resume."));
      renderNotificationControl();
    }
  }
  window.addEventListener("message", notificationMessage);
  window.addEventListener("focus", () => renderNotificationControl());
  const resultActions = $("team-result-actions"), approvalButton = $("team-open-approval");
  const resultButton = $("team-open-result"), applyButton = $("team-apply-result");
  let showingResult = false, applyInFlight = false, displayedTaskId;
  const cards = new Map();
  let selected, saved = false, opened = false, supported = false, helpersAvailable = false, disconnected = false, unavailable = false;
  let snapshot, pending = false, actionError = "", selection = 0;
  let approvalSummary, approvalPacket, approvalBinding, approvalSubmitting, approvalOpen = false, approvalLoad = 0;
  let autoDelegate, savingAutoDelegate = false;
  let transcriptRole, renderedMessages = [];
  let renderedBlocker, renderedContext, renderedChecks;
  const resultViewer = mountTeamResultViewer(window);
  const roleSettings = mountTeamRoleSettings(window, {
    save(role, settings, button) {
      if (pending || disconnected || !snapshot?.canStart) return;
      return act({ action: "settings", role, settings }, button);
    },
  });

  function renderRoleSettings() {
    if (!snapshot) return;
    const { roles, settings, modelChoices, phase, canStart } = snapshot;
    const beforeStart = phase === "idle" || (phase === "stopped" && canStart);
    roleSettings.render({ roles, settings, modelChoices, beforeStart, pending, disconnected, actionError });
  }

  function renderTeamMarkdown(target, html, text) {
    target.classList.toggle("team-markdown-plain", typeof html !== "string");
    if (typeof html === "string") target.innerHTML = html;
    else target.textContent = text;
  }

  function renderContext(requirement, taskBrief, feedback) {
    const contextKey = JSON.stringify([requirement, taskBrief, feedback]);
    if (contextKey === renderedContext) return;
    renderedContext = contextKey;
    for (const prefix of ["team-task", "team-result"]) {
      renderTeamMarkdown($(`${prefix}-brief`), taskBrief?.html, taskBrief?.markdown ?? requirement);
      const latest = $(`${prefix}-feedback`);
      latest.textContent = feedback ?? "";
      latest.parentElement.hidden = !feedback;
    }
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
    setTooltip(autoDelegateToggle, autoDelegateHint);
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
    if (!roleChanged && showingResult === result && !approvalOpen) return;
    approvalOpen = false;
    approvalLoad++;
    showingResult = result;
    if (roleChanged) {
      selected = id;
      if (snapshot) snapshot = { ...snapshot, messages: undefined };
      selection++;
      roleView.hidden = !id;
    }
    render();
    onViewChange();
    if (roleChanged && id) void refresh(true);
  }

  function backToMain() {
    setView(undefined);
    focusMain();
  }
  $("team-role-back").addEventListener("click", backToMain);
  $("team-result-back").addEventListener("click", backToMain);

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
    if (!snapshot || disconnected || applyButton.hidden || snapshot.phase !== "done" || taskId !== snapshot.taskId || round !== snapshot.round || applyToken !== snapshot.applyToken) {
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
      $("team-apply-status").textContent = `${error.message} Close this confirmation and review the current team state before trying again.`;
      confirm.disabled = false;
      await refresh(true);
    } finally {
      applyInFlight = false;
      render();
    }
  });

  function syncPanel() {
    const available = supported || helpersAvailable;
    viewToggle.hidden = saved || !available;
    panel.hidden = !opened || saved || !available;
    teamMonitor.hidden = !supported;
    const visible = !panel.hidden;
    viewToggle.setAttribute("aria-expanded", String(visible));
    const label = visible ? "Hide Agents" : "Open Agents";
    if (viewToggle.getAttribute("aria-label") !== label) {
      viewToggle.setAttribute("aria-label", label);
      updateViewTooltip();
    }
  }

  function togglePanel(open) {
    opened = open;
    syncPanel();
    if (!open) {
      if (contextDialog.open) contextDialog.close();
      roleSettings.close();
      setView(undefined);
    }
    render();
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

  function approvalPending() {
    return snapshot?.phase === "active" && snapshot.verification?.status === "awaiting" && approvalSummary?.state === "pending";
  }

  function currentApprovalBinding() {
    const binding = snapshot?.verification?.binding;
    if (!binding) return undefined;
    return JSON.stringify([binding.taskId, binding.round, binding.stage, binding.pause, binding.candidateId]);
  }

  function syncViews() {
    // A repair clears the binding; reopening verification replaces its pause even
    // on the same candidate. The host may still report the previous request's receipt.
    const leftReview = approvalOpen && snapshot?.phase === "active" &&
      (!snapshot.verification || (approvalBinding !== undefined && approvalBinding !== currentApprovalBinding()));
    const restoreFocus = leftReview && approvalView.contains(document.activeElement);
    if (leftReview) {
      approvalOpen = false;
      approvalLoad++;
      clearApprovalPacket();
    }
    const showApproval = approvalOpen && !saved;
    const approvalChanged = approvalView.hidden === showApproval;
    approvalView.hidden = !showApproval;
    roleView.hidden = showApproval || !selected;
    const phase = snapshot?.phase;
    const hasResult = ["done", "finishing", "stopped"].includes(phase) && !!snapshot.result &&
      (snapshot.verification?.status === "verified" || (snapshot.acceptanceChecks === undefined && snapshot.verification === undefined));
    if (!hasResult) showingResult = false;
    const showResult = opened && !saved && showingResult && !approvalOpen;
    const changed = resultView.hidden === showResult;
    resultView.hidden = !showResult;
    resultButton.hidden = !hasResult;
    approvalButton.hidden = !approvalPending();
    approvalButton.disabled = disconnected || approvalSubmitting === approvalSummary?.requestId;
    syncApprovalDecision();
    applyButton.hidden = !(hasResult && phase === "done" && snapshot.applyToken);
    applyButton.disabled = pending || applyInFlight || disconnected;
    resultActions.hidden = approvalButton.hidden && resultButton.hidden && applyButton.hidden;
    cancelStart.hidden = phase !== "starting";
    cancelStart.disabled = pending || disconnected;
    stop.disabled = pending || disconnected;
    if (changed || approvalChanged) onViewChange();
    if (restoreFocus) focusMain();
  }

  function render() {
    if (!snapshot) return;
    const { phase, round, maxRounds, issue, workspace, result, messages, mainChatManaged, disposition, feedback, acceptanceChecks, verification, cancellationUnacknowledged } = snapshot;
    const planningBlocked = phase === "active" && snapshot.roles.some(({ id, status }) => id === "testLead" && status === "paused") &&
      acceptanceChecks?.some(({ disposition }) => disposition === "unsupported");
    const checkStatus = verificationLabels[verification?.status ?? (planningBlocked ? "planning-blocked" : acceptanceChecks?.length ? "planned" : "")];
    const requirement = snapshot.brief ?? "";
    const firstLine = requirement.split("\n").find((line) => line.trim())?.trim().replace(/^[-*#]+\s+/, "") ?? "";
    const title = firstLine.length > 88 ? `${firstLine.slice(0, 87)}…` : firstLine;
    const workingRole = snapshot.roles.find(({ status }) => status === "working");
    const cancellationLabel = "Blocked · cancellation not acknowledged";
    const progress = phase === "done" ? (verification ? "Verified · awaiting your decision" : "Reviewed · awaiting your decision") : phase === "finishing" ? "Applying reviewed result" : phase === "stopped" ?
      (disposition === "applied" ? "Applied · team stopped" : disposition === "discarded" ? "Not applied · team stopped" : "Stopped") :
      cancellationUnacknowledged ? cancellationLabel :
      phase === "active" && (verification || planningBlocked) ? checkStatus ?? "Paused · see Main chat" :
      snapshot.roles.some(({ status }) => status === "paused") ? "Paused · see Main chat" :
      workingRole ? `${workingRole.name} working` : "Preparing";
    const roundLabel = `Round ${round}${maxRounds ? ` of ${maxRounds}` : ""}`;
    const activity = disconnected ? "" : `Team: ${phase === "idle" ? "Not started" : phase === "starting" ? "Preparing" : `${progress} · ${roundLabel}`}`;
    renderContext(requirement || (round ? "Requirement supplied as attachments." : "No requirement sent yet."), snapshot.taskBrief, feedback);
    renderVerification(acceptanceChecks, verification, checkStatus);
    const approvalHint = $("team-task-checks-approval");
    approvalHint.hidden = !(mainChatManaged && phase === "active" && verification?.status === "awaiting");
    approvalHint.textContent = approvalSummary?.state === "pending"
      ? "Open Review verification decision when ready. No browser countdown. Tests run locally, not in a sandbox."
      : "See Main chat for the candidate review. If Pi asks for approval in the terminal, review the workspace, the selected tests, and what each test is expected to verify. The tests run locally, not in a sandbox.";
    if (!displayedTaskId) displayedTaskId = snapshot.taskId;
    if (snapshot.taskId && snapshot.taskId !== displayedTaskId && phase !== "starting" && phase !== "idle") {
      displayedTaskId = snapshot.taskId;
      showingResult = false;
      selected = undefined;
      selection++;
      snapshot = { ...snapshot, messages: undefined };
      transcriptRole = undefined;
      renderedMessages = [];
      transcript.replaceChildren();
      roleView.hidden = true;
      $("team-workspace").hidden = true;
      $("team-paths").textContent = "";
      resultViewer.reset?.();
      if ($("team-apply-dialog").open) $("team-apply-dialog").close();
      onViewChange();
    }
    syncViews();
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
    const waiting = phase === "active" && snapshot.roles.some(({ status }) => status === "paused");
    const attention = waiting ? `${cancellationUnacknowledged ? cancellationLabel : verification?.status === "awaiting" ? "Awaiting verification" : "Blocked"} · see Main chat` : "";
    if ($("team-attention").textContent !== attention) $("team-attention").textContent = attention;
    $("team-attention-dot").hidden = !waiting;
    const preStart = phase === "idle" || phase === "starting";
    roles.hidden = false;
    stop.hidden = phase !== "active";
    stop.setAttribute("aria-label", "Discard unfinished team task");
    setTooltip(stop, "Discard unfinished team task and retain its workspace");
    const lifecycleNote = phase === "stopped" ? (disposition === "applied" ? "Applied. The workspace was retained." : disposition === "discarded" ? "Discarded. The workspace was retained." : "Team stopped. The workspace was retained.") : "";
    const cancellationNote = cancellationUnacknowledged && !disconnected &&
      "The worker may still be running. The retained workspace cannot be resumed. To start over, discard the unfinished task and ask Main chat to start with a fresh workspace.";
    // The paused role's report has attempt-local progress; the repair ledger is round-wide.
    const repairNote = phase === "active" && !disconnected && repairStatus(snapshot.repair, waiting && !cancellationUnacknowledged);
    const warning = [disconnected && "Team status unavailable", actionError, issue, cancellationNote, repairNote].filter(Boolean).join(" ");
    const statusNote = warning || lifecycleNote;
    if ($("team-status").textContent !== statusNote) $("team-status").textContent = statusNote;
    const chipText = [activity, warning].filter(Boolean).join(" · ");
    teamChip.hidden = saved || !panel.hidden || (phase === "idle" && !warning);
    if (teamChip.textContent !== chipText) teamChip.textContent = chipText;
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
      button.setAttribute("aria-current", String(!button.disabled && role.id === selected));
      button.dataset.state = preStart ? "not-started" : role.status;
      button.querySelector(".team-card-state").textContent = preStart ? "Not started"
        : (role.id === "testLead" && checkStatus && (verification || role.status === "done") ? checkStatus : labels[role.status]);
    }
    renderRoleSettings();
    const role = snapshot.roles.find(({ id }) => id === selected);
    if (!role) return;
    $("team-role-title").textContent = `${role.name} · ${cards.get(role.id).querySelector(".team-card-state").textContent}`;
    const blocker = $("team-blocker-note");
    blocker.hidden = role.status !== "paused";
    const duplicate = messages?.some(({ who, text }) => who === "Agent" && text === role.report);
    const blockerKey = JSON.stringify([snapshot.taskId, role.id, role.status, role.report, role.reportMarkdown?.html, duplicate]);
    if (blockerKey !== renderedBlocker) {
      renderedBlocker = blockerKey;
      blocker.replaceChildren();
      if (!blocker.hidden) {
        if (!duplicate && role.report) {
          const report = document.createElement("div");
          report.className = "team-markdown";
          renderTeamMarkdown(report, role.reportMarkdown?.html, role.report);
          blocker.append(report, document.createTextNode("\n"));
        }
        const guidance = document.createElement("p");
        guidance.textContent = "See Main chat for the next step.";
        blocker.append(guidance);
      }
    }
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
    for (const { who, text, markdown } of messages.slice(renderedMessages.length)) {
      const row = document.createElement("section");
      const label = document.createElement("strong");
      const body = document.createElement(who === "Agent" ? "div" : "p");
      label.textContent = who;
      if (who === "Agent") {
        body.className = "team-markdown";
        renderTeamMarkdown(body, markdown?.html, text);
      } else body.textContent = text;
      row.append(label, body);
      transcript.append(row);
    }
    renderedMessages = messages;
    if (follow) transcript.scrollTop = transcript.scrollHeight;
  }

  function syncApprovalDecision() {
    const matches = approvalPacket?.requestId && approvalPacket.requestId === approvalSummary?.requestId;
    const enabled = approvalOpen && matches && !disconnected && approvalPending() && approvalSubmitting !== approvalSummary.requestId;
    for (const choice of choices) choice.disabled = !enabled;
    $("team-approval-submit").disabled = !enabled || !choices.some(choice => choice.checked);
    const receipt = matches ? approvalSummary.receipt : undefined;
    $("team-approval-receipt").hidden = !receipt;
    $("team-approval-receipt").textContent = receipt?.message ?? "";
    $("team-approval-status").textContent = receipt ? "Decision recorded" : matches && approvalSummary.state === "pending"
      ? "Awaiting your decision" : "Review unavailable";
  }

  function clearApprovalPacket() {
    approvalPacket = undefined;
    for (const choice of choices) choice.checked = false;
    for (const part of ["worktree", "candidate", "round", "architect", "testlead", "diffs", "limits", "plans"]) {
      $(`team-approval-${part}`).textContent = "";
    }
  }

  function updateApprovalSummary(summary) {
    if (summary?.requestId !== approvalSummary?.requestId && approvalOpen) {
      approvalLoad++;
      clearApprovalPacket();
      $("team-approval-error").textContent = "The pending review changed. Open the current request before deciding.";
    }
    // A poll issued before a successful POST may still report that same request as pending.
    if (summary?.state === "pending" && summary.requestId === approvalSummary?.requestId && approvalSummary.receipt) return;
    approvalSummary = summary;
  }

  function renderApprovalPacket(packet) {
    approvalPacket = packet;
    $("team-approval-worktree").textContent = packet.worktree ?? "Unavailable";
    $("team-approval-candidate").textContent = packet.candidateId ?? "Unavailable";
    $("team-approval-round").textContent = String(packet.round ?? packet.binding?.verification?.round ?? "Unavailable");
    renderTeamMarkdown($("team-approval-architect"), packet.architectReasoningMarkdown?.html, packet.architectReasoning ?? "No Architect reasoning was included.");
    renderTeamMarkdown($("team-approval-testlead"), packet.testLeadRationaleMarkdown?.html, packet.testLeadRationale ?? "No Test Lead rationale was included.");
    const files = Array.isArray(packet.changedFiles) ? packet.changedFiles : [];
    const diffs = $("team-approval-diffs");
    diffs.replaceChildren();
    for (const file of files) {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      const pre = document.createElement("pre");
      summary.textContent = `${file.status ?? "Changed"} · ${file.path ?? "File"}`;
      const { start, end } = file;
      const hasRange = typeof packet.diff === "string" && Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= packet.diff.length;
      pre.textContent = hasRange ? packet.diff.slice(start, end) : "Diff unavailable for this file.";
      details.append(summary, pre);
      diffs.append(details);
    }
    if (!files.length) {
      const pre = document.createElement("pre"); pre.textContent = packet.diff || packet.files || "No file diff was included."; diffs.append(pre);
    }
    $("team-approval-limits").textContent = packet.truncated ? "The change preview is truncated; some candidate changes may not be shown." : "The displayed diff is the available candidate review preview.";
    const plans = $("team-approval-plans"); plans.replaceChildren();
    const checks = Array.isArray(packet.checks) ? packet.checks : [];
    const hostPlans = Array.isArray(packet.plans) ? packet.plans : [];
    checks.forEach((check, index) => {
      const section = document.createElement("article");
      const heading = document.createElement("h3"); heading.textContent = check.id ?? `Required check ${index + 1}`;
      const description = document.createElement("p");
      description.textContent = `${check.selection ? `Frozen test: ${check.selection.file} · ${check.selection.name}\n` : ""}Observe: ${check.observe ?? "Not specified"}\nExpected: ${check.expected ?? "Not specified"}`;
      const plan = hostPlans[index];
      const command = document.createElement("pre");
      command.textContent = plan ? `Executable: ${plan.executable}\nArguments: ${JSON.stringify(plan.args)}` : "No executable host plan is available for this check.";
      section.append(heading, description, command); plans.append(section);
    });
    $("team-approval-error").textContent = "";
    syncApprovalDecision();
  }

  async function openApproval() {
    const id = approvalSummary?.requestId;
    if (!id || disconnected || !approvalPending() || approvalSubmitting === id) return;
    approvalOpen = true;
    approvalBinding = currentApprovalBinding();
    clearApprovalPacket();
    $("team-approval-error").textContent = "";
    const load = ++approvalLoad;
    const current = () => approvalOpen && load === approvalLoad && approvalPending() && approvalSummary.requestId === id;
    syncViews();
    $("team-approval-title").focus();
    try {
      const packet = await api(`/api/team/verification-approval?requestId=${encodeURIComponent(id)}`);
      if (!current()) return;
      if (packet.requestId !== id) throw new Error("The server did not return the selected review.");
      renderApprovalPacket(packet);
    } catch (error) {
      if (current()) $("team-approval-error").textContent = `${error.message} Refresh Teams status; do not resubmit a decision.`;
    }
  }
  $("team-open-approval").addEventListener("click", () => void openApproval());
  $("team-approval-back").addEventListener("click", () => {
    approvalOpen = false;
    approvalLoad++;
    syncViews();
    if (!$("team-open-approval").hidden) $("team-open-approval").focus();
    else focusMain();
  });
  $("team-approval-choices").addEventListener("change", syncApprovalDecision);
  $("team-approval-submit").addEventListener("click", async () => {
    const requestId = approvalPacket?.requestId;
    const decision = choices.find(choice => choice.checked)?.value;
    if (!approvalOpen || disconnected || !requestId || requestId !== approvalSummary?.requestId ||
        !approvalPending() || approvalSubmitting === requestId || !decision) return;
    approvalSubmitting = requestId;
    $("team-approval-error").textContent = "";
    syncApprovalDecision();
    try {
      const result = await api("/api/team/verification-approval", { requestId, decision });
      if (requestId !== approvalSummary?.requestId) return;
      if (result.requestId !== requestId) throw new Error("The response did not match this approval request.");
      if (approvalSummary.state === "pending") {
        approvalSummary = { ...approvalSummary, state: decision === "approve" ? "approved" : "declined", receipt: result.receipt };
      }
    } catch (error) {
      if (requestId === approvalSummary?.requestId) {
        $("team-approval-error").textContent = `${error.message} Refresh status to check whether the decision was recorded. It will not be resent automatically.`;
        await refresh(true);
      }
    } finally {
      if (approvalSubmitting === requestId) approvalSubmitting = undefined;
      syncViews();
    }
  });

  renderNotificationControl();
  notificationToggle.addEventListener("click", () => {
    if (notificationConnected && notificationAttachment && notificationWindow && !notificationWindow.closed) {
      notificationWindow.postMessage({ type: "pi-chat-notification-choice", attachment: notificationNonce, enabled: !notificationsEnabled }, notificationOrigin);
      notificationState = notificationsEnabled ? "Disabling alerts for this session…" : "Enable this session in the shared notification window.";
      renderNotificationControl();
    } else void connectNotificationsFromGesture();
  });

  let request = 0, refreshing = false;
  const notificationTicketTimer = window.setInterval(() => { if (!saved && !disconnected) void refresh(true); }, 30_000);
  async function refresh(force = false) {
    if (!hasTeam || unavailable || saved || (!force && (pending || refreshing))) return;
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
      notificationBootstrap = result.notifications;
      if (reconnectRecord && !notificationBootstrap?.available) {
        notificationIdentityVerified = false;
        notificationReattachInfo = undefined;
        notificationState = notificationBootstrap?.reason || "Notifications are disconnected; the session choice is retained. Reconnect when the shared notification site is available.";
      }
      if (reconnectRecord && notificationBootstrap?.available) {
        if (reconnectRecord.preference === notificationBootstrap.preference) {
          notificationIdentityVerified = true;
          if (!notificationConnected) {
            notificationReattachInfo = notificationBootstrap;
            notificationPendingAttachment = reconnectRecord.attachment;
          }
        } else {
          invalidateNotification("Desktop alerts are off for this new session. Connect to choose whether to enable them.");
          reconnectRecord = undefined;
          notificationAttachment = undefined;
          notificationIdentityVerified = false;
          notificationReattachInfo = undefined;
          try { window.sessionStorage.removeItem(notificationAttachmentStorageKey); } catch {}
        }
      }
      syncPanel();
      if (result.roles) snapshot = result;
      updateApprovalSummary(result.verificationApproval);
      if (!savingAutoDelegate) autoDelegate = result.autoDelegate;
      updateAutoDelegate();
      if (result.roles || reconnecting) render();
      else syncViews();
    } catch (error) {
      if (!current()) return;
      disconnected = true;
      if (notificationConnected || reconnectRecord) invalidateNotification("Teams connection lost. Alerts are disconnected; reconnect to restore this session’s choice.");
      unavailable = [401, 404, 410].includes(error.status);
      updateAutoDelegate();
      render();
    } finally {
      if (sequence === request) refreshing = false;
    }
  }

  async function act(body, button) {
    if (pending || disconnected) return;
    pending = true;
    if (button) button.disabled = true;
    actionError = "";
    syncViews();
    try {
      await api("/api/team", body);
    } catch (error) {
      actionError = error.message;
    } finally {
      pending = false;
      if (button) button.disabled = false;
      render();
      await refresh(true);
    }
  }
  stop.addEventListener("click", () => {
    if (snapshot?.phase === "active" && snapshot.taskId) void act({ action: "stop", taskId: snapshot.taskId }, stop);
  });
  cancelStart.addEventListener("click", () => {
    if (snapshot?.phase === "starting") void act({ action: "cancel-start", attemptGeneration: snapshot.taskGeneration }, cancelStart);
  });

  return {
    refresh,
    refreshIfChanged(revision) {
      if (revision === undefined || revision !== snapshot?.revision || disconnected) void refresh();
    },
    viewingTeam: () => !roleView.hidden || !resultView.hidden || !approvalView.hidden,
    notificationsEnabled: () => notificationConnected && notificationsEnabled,
    notificationPermission,
    refreshNotifications() { return refresh(true); },
    disconnectNotifications() {
      window.clearInterval(notificationTicketTimer);
      invalidateNotification(notificationsEnabled ? "Alerts disconnected. Reconnect this chat to resume delivery; its session choice is retained." : "This chat is disconnected; its alerts remain off.");
    },
    deliverNotification(notice) {
      if (!notificationConnected || !notificationsEnabled || !notificationWindow || notificationWindow.closed || !notificationOrigin || !reconnectRecord?.preference || !notificationNonce) return false;
      const random = [...window.crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      const tag = `${reconnectRecord.preference}:${random}`;
      notificationWindow.postMessage({ type: "pi-chat-team-notice", attachment: notificationNonce, kind: notice.kind, tag }, notificationOrigin);
      return true;
    },
    showHelpers() {
      if (helpersAvailable) return;
      helpersAvailable = true;
      syncPanel();
    },
    setSavedView(value) {
      if (saved === value) return;
      saved = value;
      updateAutoDelegate();
      if (saved) togglePanel(false);
      else {
        syncPanel();
        void refresh(true);
      }
    },
  };
}
