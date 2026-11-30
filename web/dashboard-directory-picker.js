export function mountDashboardDirectoryPicker(window, { projects, projectName, forkLabel, submit }) {
  const { document } = window;
  const $ = (id) => document.getElementById(id);
  const dialog = $("new-chat-dialog"), field = $("new-chat-project"), options = $("new-chat-projects");
  const noMatches = $("new-chat-no-projects"), errorStatus = $("new-chat-error");
  const confirm = $("submit-new-chat"), cancel = $("cancel-new-chat");
  let source, chosen, active, pending = false;

  function highlight(option) {
    active?.setAttribute("aria-selected", "false");
    active = option;
    if (option) {
      option.setAttribute("aria-selected", "true");
      field.setAttribute("aria-activedescendant", option.id);
      option.scrollIntoView?.({ block: "nearest" });
    } else field.removeAttribute("aria-activedescendant");
  }

  function hideCompletions() {
    highlight(undefined);
    options.hidden = noMatches.hidden = true;
    field.setAttribute("aria-expanded", "false");
  }

  function showCompletions() {
    const query = chosen ? "" : field.value.trim().toLowerCase();
    const matches = projects().filter((cwd) => cwd.toLowerCase().includes(query))
      .sort((a, b) => projectName(a).localeCompare(projectName(b)) || a.localeCompare(b));
    highlight(undefined);
    options.replaceChildren(...matches.map((cwd, index) => {
      const option = document.createElement("li");
      option.id = `new-chat-option-${index}`;
      option.dataset.cwd = cwd;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", "false");
      const name = document.createElement("strong"), path = document.createElement("small");
      name.textContent = projectName(cwd);
      path.textContent = cwd;
      option.append(name, path);
      return option;
    }));
    options.hidden = !matches.length;
    noMatches.hidden = !!matches.length;
    field.setAttribute("aria-expanded", String(!!matches.length));
  }

  function choose(cwd) {
    chosen = cwd;
    field.value = cwd ?? "";
    confirm.disabled = !cwd;
    errorStatus.textContent = "";
    hideCompletions();
  }

  const submitLabel = () => source ? "Fork chat" : "Create chat";
  function open({ forkSource, currentProject }) {
    if (dialog.open || pending) return;
    source = forkSource;
    $("new-chat-heading").textContent = source ? forkLabel : "Create new chat";
    const description = $("directory-fork-description");
    description.hidden = !source;
    description.textContent = source ? `“${source.name}” stays in its current directory. The fork starts a new chat with its history.` : "";
    $("new-chat-project-label").textContent = source ? "Choose a project or paste an absolute directory path" : "Which project should the chat be in?";
    noMatches.textContent = source ? "No known projects match this path." : "No projects match your search.";
    confirm.textContent = submitLabel();
    choose(!source && projects().includes(currentProject) ? currentProject : undefined);
    dialog.showModal();
    field.focus();
    if (!chosen) showCompletions();
  }

  field.addEventListener("input", () => {
    chosen = undefined;
    confirm.disabled = !source || !field.value.trim();
    errorStatus.textContent = "";
    showCompletions();
  });
  field.addEventListener("click", showCompletions);
  field.addEventListener("blur", hideCompletions);
  // Keep focus on the combobox when an option is clicked.
  options.addEventListener("mousedown", (event) => event.preventDefault());
  options.addEventListener("click", (event) => {
    const option = event.target.closest('[role="option"]');
    if (option && !pending) choose(option.dataset.cwd);
  });
  field.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (options.hidden) showCompletions();
      const down = event.key === "ArrowDown";
      highlight(active ? (down ? active.nextElementSibling : active.previousElementSibling) ?? active
        : down ? options.firstElementChild : options.lastElementChild);
    } else if (event.key === "Enter" && !options.hidden) {
      // Fork can submit a pasted path without selecting a fuzzy match.
      const option = active ?? (!source && options.childElementCount === 1 ? options.firstElementChild : null);
      if (option) {
        event.preventDefault();
        choose(option.dataset.cwd);
      }
    } else if (event.key === "Escape" && (!options.hidden || !noMatches.hidden)) {
      event.preventDefault();
      hideCompletions();
    }
  });
  cancel.addEventListener("click", () => { if (!pending) dialog.close(); });
  dialog.addEventListener("cancel", (event) => { if (pending) event.preventDefault(); });
  $("new-chat-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const cwd = field.value;
    if (!dialog.open || pending || !cwd.trim() || (!source && cwd !== chosen)) return;
    if (!source && !projects().includes(cwd)) {
      choose(undefined);
      errorStatus.textContent = "That project is no longer available. Choose another project.";
      field.focus();
      showCompletions();
      return;
    }
    hideCompletions();
    pending = field.disabled = confirm.disabled = cancel.disabled = true;
    confirm.textContent = "Starting…";
    errorStatus.textContent = "";
    try {
      await submit({ source, cwd });
      dialog.close();
    } catch (error) {
      errorStatus.textContent = error.message;
    } finally {
      pending = field.disabled = confirm.disabled = cancel.disabled = false;
      confirm.textContent = submitLabel();
      if (dialog.open) field.focus();
    }
  });

  return { open };
}
