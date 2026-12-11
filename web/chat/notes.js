import TurndownService from "../../node_modules/turndown/lib/turndown.browser.es.js";
import { strikethrough, tables } from "../../node_modules/turndown-plugin-gfm/lib/turndown-plugin-gfm.es.js";

const toMarkdown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
toMarkdown.use([strikethrough, tables]);
toMarkdown.addRule("tableCell", {
  filter: ["th", "td"],
  // A literal pipe in a cell must not turn into a new column on preview.
  replacement: (content, cell) => `${cell.previousElementSibling ? " " : "| "}${content.replaceAll("|", "\\|")} |`,
});
// Selections without a table header should stay readable rather than become raw HTML.
toMarkdown.addRule("partialTable", {
  filter: (node) => node.nodeName === "TABLE" && node.rows[0]?.parentElement.tagName !== "THEAD",
  replacement: (content) => `\n\n${content.trim().replace(/\n+/g, "  \n")}\n\n`,
});

const noSession = "Session ID unavailable. Run /reload in Pi, then reopen /chat to save this note.";

export function mountChatNotes(window, { sessionId, api, setTooltip, attachmentUi }) {
  const { document } = window;
  const $ = (id) => document.getElementById(id);
  const note = $("chat-note");
  const dialog = $("chat-note-dialog");
  const input = $("chat-note-input");
  const preview = $("chat-note-preview");
  const previewToggle = $("chat-note-preview-toggle");
  const copy = $("chat-note-copy");
  const expand = $("chat-note-expand");
  const statusElement = $("chat-note-status");
  const attach = $("chat-note-attach");
  const filePicker = $("chat-note-file");
  const fileList = $("chat-note-attachments");
  const fileStatus = $("chat-note-attachments-status");
  const { renderAttachmentList, readAttachments } = attachmentUi;
  let attachments = [];
  let canAttach = false;
  let updatingAttachments = false;
  const id = typeof sessionId === "string" && sessionId ? sessionId : undefined;
  let ready = !id;
  let loaded = false;
  let saveTimer;
  let saveQueue = Promise.resolve();
  let previewing = false;
  let previewRequest = 0;
  let home;

  function status(message, error = false) {
    statusElement.textContent = message;
    statusElement.classList.toggle("error", error);
  }

  function updateCopy() {
    copy.disabled = !ready || !input.value.trim();
  }

  function updateAttachmentControls() {
    attach.disabled = !canAttach || updatingAttachments;
    for (const button of fileList.querySelectorAll("button")) button.disabled = updatingAttachments;
  }

  function renderFiles() {
    renderAttachmentList(fileList, attachments, (index) => {
      void updateAttachments(() => attachments.filter((_, i) => i !== index));
    }, { download: true });
  }

  async function updateAttachments(getFiles) {
    if (!canAttach || updatingAttachments) return;
    updatingAttachments = true;
    updateAttachmentControls();
    fileStatus.classList.remove("error");
    fileStatus.textContent = "Saving note attachments…";
    try {
      const next = await getFiles();
      await api("/api/note/attachments", { attachments: next });
      attachments = next;
      renderFiles();
      fileStatus.textContent = "Note attachments saved.";
    } catch (error) {
      fileStatus.classList.add("error");
      fileStatus.textContent = error.message || "Could not save note attachments.";
    } finally {
      updatingAttachments = false;
      updateAttachmentControls();
    }
  }

  function attachFiles(files) {
    if (!files.length) return;
    void updateAttachments(async () => [...attachments, ...await readAttachments(files, attachments)]);
  }

  async function load() {
    if (!id) {
      status(noSession, true);
      updateCopy();
      return;
    }
    input.disabled = expand.disabled = previewToggle.disabled = true;
    status("Loading this chat’s saved note…");
    let legacyNote = null;
    const legacyKey = `pi-annotate:markdown-note:v1:${id}`;
    try { legacyNote = window.localStorage.getItem(legacyKey); } catch { /* Server storage stays authoritative. */ }
    try {
      const saved = await api("/api/note");
      if (typeof saved.markdown !== "string") throw new Error("Invalid saved note response.");
      let markdown = saved.markdown;
      if (!markdown && legacyNote) {
        await api("/api/note", { markdown: legacyNote });
        markdown = legacyNote;
      }
      input.value = markdown;
      if (Array.isArray(saved.attachments)) {
        canAttach = true;
        attachments = saved.attachments;
        renderFiles();
        updateAttachmentControls();
      }
      try { window.localStorage.removeItem(legacyKey); } catch { /* Migration can be retried next time. */ }
      loaded = true;
      status("");
    } catch (error) {
      input.value = legacyNote ?? "";
      status(error.message || "Could not load this chat’s saved note.", true);
    } finally {
      ready = true;
      input.disabled = expand.disabled = previewToggle.disabled = false;
      updateCopy();
    }
  }

  function restoreFromDialog() {
    if (!home) return;
    const { parent, nextSibling } = home;
    parent.insertBefore(note, nextSibling?.parentNode === parent ? nextSibling : null);
    home = undefined;
    updateExpandControl(false);
  }

  function updateExpandControl(expanded) {
    const label = `${expanded ? "Collapse" : "Expand"} Markdown note`;
    expand.setAttribute("aria-expanded", String(expanded));
    expand.setAttribute("aria-label", label);
    setTooltip(expand, `${label} (Ctrl+Shift+X)`);
  }

  expand.setAttribute("aria-keyshortcuts", "Control+Shift+X");
  updateExpandControl(false);
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.code !== "KeyX" ||
        !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return;
    if (expand.disabled || expand.closest("[hidden]") || document.querySelector("dialog[open]:not(#chat-note-dialog)")) return;
    event.preventDefault();
    if (!event.repeat) expand.click();
  });

  expand.addEventListener("click", () => {
    if (dialog.open) {
      dialog.close();
      return;
    }
    home = { parent: note.parentNode, nextSibling: note.nextSibling };
    dialog.append(note);
    updateExpandControl(true);
    try { dialog.showModal(); }
    catch {
      restoreFromDialog();
      status("Could not expand the Markdown note.", true);
    }
  });
  dialog.addEventListener("close", restoreFromDialog);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });

  function markdownForClose() {
    return id && ready ? input.value : undefined;
  }

  async function save() {
    window.clearTimeout(saveTimer);
    const markdown = markdownForClose();
    if (markdown === undefined) return;
    const pending = saveQueue.catch(() => {}).then(() => api("/api/note", { markdown }));
    saveQueue = pending;
    try {
      await pending;
      if (markdown === input.value) status("Saved for this chat.");
    } catch (error) {
      if (markdown === input.value) status(error.message || "Could not save this chat’s note.", true);
    }
  }

  input.addEventListener("input", () => {
    updateCopy();
    status("");
    if (!id) {
      status(noSession, true);
      return;
    }
    if (!ready) return;
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => { void save(); }, 350);
  });
  input.addEventListener("blur", () => { void save(); });
  input.addEventListener("paste", (event) => {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (!files.length || !canAttach) return;
    event.preventDefault();
    attachFiles(files);
  });
  attach.addEventListener("click", () => filePicker.click());
  filePicker.addEventListener("change", () => {
    const files = Array.from(filePicker.files);
    filePicker.value = "";
    attachFiles(files);
  });

  function showEditor() {
    input.hidden = false;
    preview.hidden = true;
    previewing = false;
    previewToggle.setAttribute("aria-label", "Preview note");
    setTooltip(previewToggle, "Preview Markdown note");
    previewToggle.setAttribute("aria-pressed", "false");
  }

  function append(fragment) {
    if (!loaded) {
      status(id ? "The saved note is not loaded. Reopen the chat if this persists." : noSession, true);
      return;
    }
    const text = toMarkdown.turndown(fragment) || fragment.textContent.trim();
    if (!text) return;
    const current = input.value;
    const separator = !current || current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
    const next = current + separator + text;
    if (next.length > input.maxLength) {
      status("This would exceed the Markdown note’s 32,000-character limit.", true);
      return;
    }
    input.value = next;
    if (previewing) showEditor();
    input.scrollTop = input.scrollHeight;
    updateCopy();
    status("Added to note. Saving…");
    void save();
    void showPreview();
  }

  async function showPreview() {
    const request = ++previewRequest;
    previewToggle.disabled = true;
    const markdown = input.value;
    try {
      const { html } = await api("/api/markdown", { markdown });
      if (request !== previewRequest || markdown !== input.value) return;
      preview.innerHTML = html || "<p>Nothing to preview yet.</p>";
      input.hidden = true;
      preview.hidden = false;
      previewing = true;
      previewToggle.setAttribute("aria-label", "Edit note");
      setTooltip(previewToggle, "Edit Markdown note");
      previewToggle.setAttribute("aria-pressed", "true");
    } catch (error) {
      if (request === previewRequest && markdown === input.value) status(error.message || "Could not preview this note.", true);
    } finally {
      if (request === previewRequest) previewToggle.disabled = false;
    }
  }

  previewToggle.addEventListener("click", () => {
    if (previewing) {
      showEditor();
      input.focus();
    } else {
      status("");
      void showPreview();
    }
  });
  copy.addEventListener("click", async () => {
    try {
      await window.navigator.clipboard.writeText(input.value);
      status("Copied Markdown to clipboard.");
    } catch {
      status("Clipboard access failed. Select and copy the note text instead.", true);
    }
  });

  note.hidden = false;
  void load();
  return { append, markdownForClose, hasPendingAttachments: () => updatingAttachments };
}
