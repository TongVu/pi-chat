const settingsCommands = [
  { name: "/model", description: "Choose the current model", command: "model" },
  { name: "/thinking", description: "Choose the thinking effort", command: "thinking" },
];
const skillCommand = { name: "/skill", description: "Browse available skills" };

// Browsers can represent line breaks in editable text as newlines, BRs or blocks.
// Ignore the final placeholder BR and all of the controls inside each chip.
function inlineDraft(editor, range) {
  let text = "", caret;
  function read(parent) {
    for (const node of parent.childNodes) {
      if (range?.startContainer === parent && parent.childNodes[range.startOffset] === node) caret = text.length;
      if (node.nodeType === 3) {
        if (range?.startContainer === node) caret = text.length + range.startOffset;
        text += node.data;
      } else if (node.nodeName === "BR") {
        if (node.nextSibling) text += "\n";
      } else if (node.nodeType === 1 && !node.matches(".chat-image-chip")) {
        if (node.matches("div, p") && node.previousSibling) text += "\n";
        read(node);
      }
    }
    if (range?.startContainer === parent && range.startOffset === parent.childNodes.length) caret = text.length;
  }
  read(editor);
  return { text, caret: caret ?? text.length };
}

function adjacentChip(editor, range, backward) {
  const node = range.startContainer;
  const offset = range.startOffset;
  const direction = backward ? "previousSibling" : "nextSibling";
  let neighbor;
  if (node.nodeType === 1 && editor.contains(node)) neighbor = node.childNodes[backward ? offset - 1 : offset];
  else if (node.nodeType === 3 && offset === (backward ? 0 : node.length)) neighbor = node[direction];
  while (neighbor?.nodeType === 3 && !neighbor.length) neighbor = neighbor[direction];
  return neighbor?.matches?.(".chat-image-chip") ? neighbor : null;
}

export function mountComposerDraft(window, { sender, attachmentUi, status, setTooltip, canStopReply, stopReply, isViewingLive, openModelControl }) {
  const $ = (id) => window.document.getElementById(id);
  const form = $("chat-form");
  const chatInput = $("chat-input");
  const editor = $("chat-inline");
  const chips = new WeakMap(); // Keep presentation state out of the attachment payload.
  const activeInput = () => editor.hidden ? chatInput : editor;
  const tooLong = () => chatInput.value.length > chatInput.maxLength;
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
    action.disabled = stopMode ? stopping : !exactCommand() && ((!body.text && !body.attachments) || readingFiles || tooLong() || !sender.canSend(body));
    const editable = chatInput.readOnly ? "false" : "plaintext-only";
    if (editor.getAttribute("contenteditable") !== editable) editor.setAttribute("contenteditable", editable);
    $("chat-length-error").hidden = !tooLong();
    updatePicker();
    $("chat-attach").disabled = chatInput.readOnly || readingFiles;
    for (const button of form.querySelectorAll("#chat-attachments button, #chat-inline button")) button.disabled = chatInput.readOnly || readingFiles;
  }

  function setAttachments(next) {
    // Don't retain removed files after a failed send.
    sender.invalidateRetry("attachments");
    attachments = next;
    const listed = attachments.filter((file) => !chips.has(file));
    renderAttachmentList($("chat-attachments"), listed, (index) => {
      setAttachments(attachments.filter((file) => file !== listed[index]));
      status("File removed from your draft.");
    });
    updateControls();
  }

  function showAttachmentError(message) {
    attachmentError.textContent = `${message} To edit a file that’s already on Pi’s machine, paste its full path into your message instead.`;
  }

  function showInline(show) {
    editor.hidden = !show;
    chatInput.hidden = show;
    $("chat-expand").setAttribute("aria-controls", activeInput().id);
  }

  function editorRange() {
    const selection = window.getSelection();
    if (!selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (editor.contains(range.commonAncestorContainer)) return range.cloneRange();
  }

  // Keep the textarea as the plain message source. Never serialize chip labels.
  function syncEditor(next = attachments) {
    const kept = next.filter((file) => !chips.has(file) || editor.contains(chips.get(file)));
    const hasImages = kept.some((file) => chips.has(file));
    const { text, caret } = inlineDraft(editor, hasImages ? undefined : editorRange());
    chatInput.value = text;
    if (!hasImages) {
      showInline(false);
      editor.replaceChildren();
      chatInput.focus({ preventScroll: true });
      chatInput.setSelectionRange(caret, caret);
    }
    if (next !== attachments || kept.length !== attachments.length) setAttachments(kept);
    else updateControls();
  }

  function removeChip(chip) {
    const range = window.document.createRange();
    range.setStartBefore(chip);
    chip.remove();
    editor.focus({ preventScroll: true });
    window.getSelection().collapse(range.startContainer, range.startOffset);
    syncEditor();
  }

  function insertImages(images, selection) {
    let range = selection.range;
    if (editor.hidden) {
      const text = window.document.createTextNode(chatInput.value);
      editor.replaceChildren(text);
      range = window.document.createRange();
      // A slow file read must not replace newly typed text or a newer selection.
      const unchanged = selection.value === chatInput.value;
      range.setStart(text, unchanged ? selection.start : chatInput.selectionStart);
      range.setEnd(text, unchanged ? selection.end : chatInput.selectionStart);
      showInline(true);
    } else if (!range || !editor.contains(range.commonAncestorContainer)) {
      range = window.document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
    }
    range.deleteContents();
    for (const file of images) {
      const chip = attachmentUi.createImageChip(file, () => removeChip(chip), (name) => {
        if (name.length > 255 || /[\x00-\x1f/\\]/.test(name)) {
          attachmentError.textContent = "Use up to 255 characters without slashes or control characters.";
          return false;
        }
        attachmentError.textContent = "";
        file.name = name;
        setAttachments([...attachments]);
        return true;
      });
      chips.set(file, chip);
      range.insertNode(chip);
      range.setStartAfter(chip);
      range.collapse(true);
    }
    editor.focus({ preventScroll: true });
    window.getSelection().collapse(range.startContainer, range.startOffset);
  }

  async function attachFiles(files, pasted = false) {
    if (!files.length || chatInput.readOnly || readingFiles) return;
    attachmentError.textContent = "";
    readingFiles = true;
    updateControls();
    try {
      const selection = editor.hidden
        ? { value: chatInput.value, start: chatInput.selectionStart, end: chatInput.selectionEnd }
        : { range: editorRange() };
      const added = await readAttachments(files, attachments);
      const images = pasted ? added.filter((_, index) => attachmentUi.isImageFile(files[index])) : [];
      const next = [...attachments, ...added];
      if (images.length) {
        insertImages(images, selection);
        syncEditor(next);
      } else setAttachments(next);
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
      editor.replaceChildren(...draft.nodes);
      showInline(draft.nodes.length > 0);
      setAttachments(draft.attachments);
      status("Stopped. Edit your message, then send it again.");
      if (!form.closest("[hidden]")) {
        activeInput().focus({ preventScroll: true });
        if (editor.hidden) chatInput.setSelectionRange(chatInput.value.length, chatInput.value.length);
        else window.getSelection().collapse(editor, editor.childNodes.length);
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
  editor.addEventListener("input", () => syncEditor());
  for (const input of [chatInput, editor]) {
    input.addEventListener("compositionstart", () => { composing = true; updatePicker(); });
    input.addEventListener("compositionend", () => { composing = false; updateControls(); });
    input.addEventListener("keydown", keyDown);
    input.addEventListener("paste", paste);
  }
  function keyDown(event) {
    if (event.target !== event.currentTarget) return;
    if (!editor.hidden && !chatInput.readOnly && !composing && !event.isComposing && (event.key === "Backspace" || event.key === "Delete")) {
      const range = editorRange();
      const chip = range?.collapsed && adjacentChip(editor, range, event.key === "Backspace");
      if (chip) { event.preventDefault(); removeChip(chip); return; }
    }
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
  }
  function paste(event) {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length || chatInput.readOnly) return;
    event.preventDefault();
    void attachFiles(files, true);
  }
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
    activeInput().focus({ preventScroll: true });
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
    if (!composing && !readingFiles && !tooLong() && action.type === "submit" && (body.text || body.attachments)) {
      void sender.send(body, (result) => {
        const requestId = result?.stoppableRequestId;
        sentDraft = requestId ? { requestId, text: chatInput.value, attachments, nodes: [...editor.childNodes] } : undefined;
        const refocus = editor.contains(window.document.activeElement);
        editor.replaceChildren();
        showInline(false);
        chatInput.value = "";
        if (refocus) chatInput.focus({ preventScroll: true });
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
    focus: () => activeInput().focus({ preventScroll: true }),
  };
}
