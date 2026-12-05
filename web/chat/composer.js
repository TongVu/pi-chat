const settingsCommands = [
  { name: "/model", description: "Choose the current model", command: "model" },
  { name: "/thinking", description: "Choose the thinking effort", command: "thinking" },
];
const skillCommand = { name: "/skill", description: "Browse available skills" };

export function mountComposerDraft(window, { sender, attachmentUi, status, setTooltip, canStopReply, stopReply, isViewingLive, openModelControl }) {
  const $ = (id) => window.document.getElementById(id);
  const form = $("chat-form");
  const chatInput = $("chat-input");
  const chatFile = $("chat-file");
  const attachmentError = $("chat-attachment-error");
  const action = $("chat-send");
  const { renderAttachmentList, readAttachments } = attachmentUi;
  let attachments = [];
  let readingFiles = false;
  let sentDraft;
  let stopping = false;
  let skills = [];
  let highlighted = 0;
  let dismissed = false;
  let composing = false;
  const skillOptions = $("chat-skill-options");

  function canStop() {
    // Never replace a newer draft, even if Pi became stoppable again after a poll.
    return sentDraft && !sender.sending && !chatInput.value && !attachments.length && !readingFiles && canStopReply(sentDraft.requestId);
  }

  function composerBody() {
    const raw = chatInput.value;
    // Keep leading whitespace on slash-looking text: trimming could turn a quoted-looking
    // command into a leading native skill invocation before the server validates it.
    const text = /^\s+\//.test(raw) ? raw : raw.trim();
    return { text, ...(attachments.length ? { attachments } : {}) };
  }

  function canUseCommands() {
    return isViewingLive() && !chatInput.readOnly && !composing && !attachments.length && !readingFiles;
  }

  function exactCommand() {
    return canUseCommands() && settingsCommands.find(({ name }) => name === chatInput.value);
  }

  function runCommand({ command }) {
    chatInput.value = "";
    updateControls();
    void openModelControl(command);
  }

  function matchingOptions() {
    const value = chatInput.value;
    if (!canUseCommands() || dismissed || chatInput.selectionStart !== value.length || chatInput.selectionEnd !== value.length) return [];
    const match = value.match(/^\/skill(?::([A-Za-z0-9_-]*))?$/);
    if (match) return skills.filter(({ name }) => name.startsWith(match[1] ?? ""));
    if (!value.startsWith("/")) return [];
    const commands = skills.length ? [...settingsCommands, skillCommand] : settingsCommands;
    return commands.filter(({ name }) => name.startsWith(value));
  }

  function updatePicker() {
    const matches = matchingOptions();
    if (!matches.length) {
      skillOptions.hidden = true;
      skillOptions.replaceChildren();
      chatInput.setAttribute("aria-expanded", "false");
      chatInput.removeAttribute("aria-activedescendant");
      return;
    }
    highlighted = Math.min(highlighted, matches.length - 1);
    skillOptions.replaceChildren(...matches.map((skill, index) => {
      const item = window.document.createElement("li");
      item.id = `chat-skill-option-${index}`;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(index === highlighted));
      item.className = index === highlighted ? "selected" : "";
      const name = window.document.createElement("strong");
      name.textContent = skill.name;
      item.append(name);
      if (skill.description) {
        const description = window.document.createElement("small");
        description.textContent = skill.description;
        item.append(description);
      }
      item.addEventListener("click", () => selectOption(skill));
      return item;
    }));
    skillOptions.hidden = false;
    skillOptions.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
    chatInput.setAttribute("aria-expanded", "true");
    chatInput.setAttribute("aria-activedescendant", `chat-skill-option-${highlighted}`);
    function selectOption(selected) {
      // Recheck after pointer focus/selection changes; never act on a stale option.
      if (!matchingOptions().some(({ name }) => name === selected.name)) { updatePicker(); return; }
      if (selected.command) { runCommand(selected); return; }
      chatInput.value = selected === skillCommand ? "/skill" : `/skill:${selected.name} `;
      dismissed = false;
      highlighted = 0;
      chatInput.focus({ preventScroll: true });
      chatInput.setSelectionRange(chatInput.value.length, chatInput.value.length);
      updateControls();
    }
    skillOptions._selectHighlighted = () => selectOption(matches[highlighted]);
    skillOptions._move = (delta) => { highlighted = (highlighted + delta + matches.length) % matches.length; updatePicker(); };
  }

  function updateControls() {
    const body = composerBody();
    const stopMode = canStop() || stopping;
    const type = stopMode ? "button" : "submit";
    if (action.type !== type) {
      action.type = type;
      action.firstElementChild.textContent = stopMode ? "✍️" : "💬";
      action.setAttribute("aria-label", stopMode ? "Stop and edit" : "Send message");
      setTooltip(action, stopMode ? "Stop and edit" : "Send message (Enter)");
    }
    chatInput.readOnly = sender.sending || stopMode || !isViewingLive();
    action.disabled = stopMode ? stopping : !exactCommand() && ((!body.text && !body.attachments) || readingFiles || !sender.canSend(body));
    updatePicker();
    $("chat-attach").disabled = chatInput.readOnly || readingFiles;
    for (const button of $("chat-attachments").querySelectorAll("button")) button.disabled = chatInput.readOnly || readingFiles;
  }

  function setAttachments(next) {
    // Don't retain removed files after a failed send.
    sender.invalidateRetry("attachments");
    attachments = next;
    renderAttachmentList($("chat-attachments"), attachments, (index) => {
      setAttachments(attachments.filter((_, i) => i !== index));
      status("File removed from your draft.");
    });
    updateControls();
  }

  function showAttachmentError(message) {
    attachmentError.textContent = `${message} To edit a file that’s already on Pi’s machine, paste its full path into your message instead.`;
  }

  async function attachFiles(files) {
    if (!files.length || chatInput.readOnly || readingFiles) return;
    attachmentError.textContent = "";
    readingFiles = true;
    updateControls();
    try {
      setAttachments([...attachments, ...await readAttachments(files, attachments)]);
      status(`${files.length === 1 ? "File" : `${files.length} files`} attached. Press Enter or click Send when ready.`);
    } catch (error) {
      showAttachmentError(error.message);
    } finally {
      readingFiles = false;
      updateControls();
    }
  }

  const expand = $("chat-expand");
  expand.addEventListener("click", () => {
    const expanded = expand.getAttribute("aria-expanded") !== "true";
    const text = `${expanded ? "Collapse" : "Expand"} message composer`;
    expand.setAttribute("aria-expanded", String(expanded));
    expand.setAttribute("aria-label", text);
    setTooltip(expand, text);
  });

  action.addEventListener("click", async (event) => {
    if (action.type !== "button") return;
    event.preventDefault();
    if (stopping || !canStop()) return;
    const draft = sentDraft;
    stopping = true;
    updateControls();
    status("Stopping Pi…");
    try {
      await stopReply(draft.requestId);
      sentDraft = undefined;
      chatInput.value = draft.text;
      setAttachments(draft.attachments);
      status("Stopped. Edit your message, then send it again.");
      if (!form.closest("[hidden]")) {
        chatInput.focus({ preventScroll: true });
        chatInput.setSelectionRange(chatInput.value.length, chatInput.value.length);
      }
    } catch (error) {
      if (error.status === 409) sentDraft = undefined;
      status(error.message || "Could not stop Pi.", true);
    } finally {
      stopping = false;
      updateControls();
    }
  });

  chatInput.addEventListener("input", () => { dismissed = false; highlighted = 0; updateControls(); });
  for (const eventName of ["keyup", "click", "select", "pointerup"]) chatInput.addEventListener(eventName, updatePicker);
  window.document.addEventListener("selectionchange", updatePicker);
  chatInput.addEventListener("compositionstart", () => { composing = true; updatePicker(); });
  chatInput.addEventListener("compositionend", () => { composing = false; updateControls(); });
  chatInput.addEventListener("keydown", (event) => {
    updatePicker();
    if (composing) return;
    if (skillOptions.hidden === false && !event.isComposing && event.keyCode !== 229 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); skillOptions._move(event.key === "ArrowDown" ? 1 : -1); return; }
      if (event.key === "Escape") { event.preventDefault(); dismissed = true; updatePicker(); return; }
      if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) { event.preventDefault(); skillOptions._selectHighlighted(); return; }
    }
    if (event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat && action.type === "submit" && !action.disabled) form.requestSubmit();
  });
  chatInput.addEventListener("paste", (event) => {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length || chatInput.readOnly) return;
    event.preventDefault();
    void attachFiles(files);
  });
  form.addEventListener("dragover", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = chatInput.readOnly || readingFiles ? "none" : "copy";
  });
  form.addEventListener("drop", (event) => {
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (!files.length && !event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    if (chatInput.readOnly || readingFiles) return;
    chatInput.focus({ preventScroll: true });
    if (!files.length) {
      showAttachmentError("No file was available from the drop. Try using Attach files.");
      return;
    }
    void attachFiles(files);
  });
  $("chat-attach").addEventListener("click", () => chatFile.click());
  chatFile.addEventListener("change", () => {
    const files = Array.from(chatFile.files);
    chatFile.value = "";
    void attachFiles(files);
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const command = exactCommand();
    if (command) { runCommand(command); return; }
    const body = composerBody();
    if (!composing && !readingFiles && action.type === "submit" && (body.text || body.attachments)) {
      void sender.send(body, (result) => {
        const requestId = result?.stoppableRequestId;
        sentDraft = requestId ? { requestId, text: chatInput.value, attachments } : undefined;
        chatInput.value = "";
        attachmentError.textContent = "";
        setAttachments([]);
      });
    }
  });

  return {
    updateControls,
    setSkills: (next) => { skills = Array.isArray(next) ? next : []; updatePicker(); },
    forgetSentDraft: () => { sentDraft = undefined; },
    hasDraft: () => Boolean(chatInput.value.trim() || attachments.length || readingFiles),
    focus: () => chatInput.focus({ preventScroll: true }),
  };
}
