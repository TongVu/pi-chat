export function mountTeamForm(window, { attachmentUi, onSubmit, onReadFiles, onShapingChange, setTooltip }) {
  const { document } = window;
  const $ = (id) => document.getElementById(id);
  const form = $("team-start"), brief = $("team-brief"), submit = $("team-submit");
  const pick = $("team-attach"), files = $("team-files"), list = $("team-attachments");
  const status = $("team-setup-status");
  const shapingChoice = $("team-shaping-choice"), productOwner = $("team-include-product-owner");
  let attachments = [], reading = false, submitting = false, fileError = "", generation = 0;
  let state = {};

  function update() {
    const { locked, preparing, problem, feedback } = state;
    const disabled = Boolean(locked || preparing || reading || submitting);
    shapingChoice.hidden = Boolean(feedback);
    productOwner.disabled = disabled || Boolean(feedback);
    brief.readOnly = pick.disabled = files.disabled = disabled;
    submit.hidden = Boolean(preparing);
    submit.disabled = disabled || (!brief.value.trim() && !attachments.length);
    for (const button of list.querySelectorAll("button")) button.disabled = disabled;
    const error = problem || fileError;
    status.textContent = error || (preparing ? "Preparing the shared workspace…" : reading ? "Reading files…" : "");
    status.classList.toggle("error", Boolean(error));
  }

  function renderAttachments() {
    attachmentUi.renderAttachmentList(list, attachments, (index) => {
      if (pick.disabled) return;
      attachments.splice(index, 1);
      renderAttachments();
      update();
    });
  }

  async function addFiles(selected) {
    if (!selected.length || pick.disabled) return;
    reading = true;
    fileError = "";
    onReadFiles();
    update();
    const version = generation;
    try {
      const read = await attachmentUi.readAttachments(selected, attachments);
      if (version !== generation) return;
      attachments.push(...read);
      renderAttachments();
    } catch (error) {
      if (version === generation) fileError = error.message;
    } finally {
      reading = false;
      update();
    }
  }

  pick.addEventListener("click", () => files.click());
  files.addEventListener("change", () => {
    const selected = Array.from(files.files);
    files.value = "";
    void addFiles(selected);
  });
  productOwner.addEventListener("change", onShapingChange);
  brief.addEventListener("input", update);
  brief.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat && !submit.disabled) form.requestSubmit(submit);
  });
  brief.addEventListener("paste", (event) => {
    const selected = Array.from(event.clipboardData?.files ?? []);
    if (!selected.length) return;
    event.preventDefault();
    void addFiles(selected);
  });
  form.addEventListener("dragover", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = pick.disabled ? "none" : "copy";
  });
  form.addEventListener("drop", (event) => {
    const selected = Array.from(event.dataTransfer?.files ?? []);
    if (!selected.length && !event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    void addFiles(selected);
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const draft = { brief: brief.value, ...(attachments.length ? { attachments: [...attachments] } : {}) };
    submitting = true;
    update();
    try {
      await onSubmit(draft);
    } finally {
      submitting = false;
      update();
    }
  });

  return {
    render(next) { state = next; update(); },
    clearFileError() { fileError = ""; },
    reset() {
      generation++;
      brief.value = files.value = fileError = "";
      productOwner.checked = false;
      attachments = [];
      renderAttachments();
      update();
    },
    configure({ title, description, placeholder, action }) {
      $("team-setup-title").textContent = title;
      $("team-setup-description").textContent = description;
      brief.placeholder = placeholder;
      submit.setAttribute("aria-label", action);
      setTooltip(submit, action);
    },
    focus: () => brief.focus(),
    includesProductOwner: () => productOwner.checked,
    hasDraft: () => Boolean(brief.value.trim() || attachments.length || reading || (!state.feedback && productOwner.checked)),
  };
}
