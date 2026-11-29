export function mountTeamRoleSettings(window, { save }) {
  const { document } = window;
  const controls = new Map();
  let modelChoices, active;

  function close(restoreFocus = false) {
    if (!active) return;
    const { popover, gear } = active;
    active = undefined;
    popover.hidden = true;
    gear.setAttribute("aria-expanded", "false");
    if (restoreFocus) gear.focus({ preventScroll: true });
  }

  function position() {
    if (!active) return;
    const { popover, gear } = active;
    const anchor = gear.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
    const margin = 8, gap = 6;
    popover.style.maxHeight = `${Math.max(0, viewportHeight - 2 * margin)}px`;
    const { offsetWidth: width, offsetHeight: height } = popover;
    const below = anchor.bottom + gap, above = anchor.top - gap - height;
    const top = below + height > viewportHeight - margin && above >= margin ? above : below;
    popover.style.left = `${Math.max(margin, Math.min(anchor.right - width, viewportWidth - width - margin))}px`;
    popover.style.top = `${Math.max(margin, Math.min(top, viewportHeight - height - margin))}px`;
  }

  window.addEventListener("resize", position);
  window.addEventListener("scroll", position, true);
  document.addEventListener("pointerdown", (event) => {
    if (active && !active.popover.contains(event.target) && !event.target.closest?.(".team-agent-gear")) close();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || !active) return;
    event.preventDefault();
    close(true);
  });

  function populateOptions({ id, modelInput, options }) {
    if (!modelChoices || modelInput.readOnly) return;
    const allSelected = modelInput.selectionStart === 0 && modelInput.selectionEnd === modelInput.value.length;
    const query = allSelected ? "" : modelInput.value.trim().toLowerCase();
    const choices = modelChoices.filter(({ key, label }) => label.toLowerCase().includes(query) || key.toLowerCase().includes(query));
    options.replaceChildren(...choices.map(({ key, label }, index) => {
      const option = document.createElement("li");
      option.id = `team-${id}-model-option-${index}`;
      option.dataset.key = key;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", "false");
      option.textContent = label;
      return option;
    }));
    options.hidden = !choices.length;
    modelInput.setAttribute("aria-expanded", String(!!choices.length));
    position();
  }

  function attach(wrapper, id, name) {
    const gear = document.createElement("button");
    gear.type = "button";
    gear.className = "secondary team-agent-gear";
    gear.setAttribute("aria-label", `Configure ${name} model and effort`);
    gear.setAttribute("aria-expanded", "false");
    gear.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="m19.4 15 .1.1 1.4 1.1-1.4 2.4-1.7-.6a8 8 0 0 1-1.5.9l-.3 1.8h-2.8l-.3-1.8a8 8 0 0 1-1.5-.9l-1.7.6-1.4-2.4 1.4-1.1a7 7 0 0 1 0-1.8l-1.4-1.1 1.4-2.4 1.7.6a8 8 0 0 1 1.5-.9l.3-1.8h2.8l.3 1.8a8 8 0 0 1 1.5.9l1.7-.6 1.4 2.4-1.4 1.1a7 7 0 0 1 0 1.8Z"/></svg>';
    const popover = document.createElement("div");
    popover.className = "team-agent-settings";
    popover.hidden = true;
    popover.id = `team-${id}-settings`;
    popover.setAttribute("role", "group");
    popover.setAttribute("aria-label", `${name} model settings`);
    gear.setAttribute("aria-controls", popover.id);
    const modelLabel = document.createElement("label");
    modelLabel.textContent = "Model";
    const modelInput = document.createElement("input");
    modelInput.type = "text";
    modelInput.setAttribute("role", "combobox");
    modelInput.setAttribute("aria-autocomplete", "list");
    modelInput.setAttribute("aria-expanded", "false");
    modelInput.setAttribute("aria-label", `${name} model`);
    modelInput.autocomplete = "off";
    const options = document.createElement("ul");
    options.className = "team-agent-model-options";
    options.id = `team-${id}-model-options`;
    options.setAttribute("role", "listbox");
    options.hidden = true;
    modelInput.setAttribute("aria-controls", options.id);
    modelLabel.append(modelInput);
    const effortLabel = document.createElement("span");
    effortLabel.className = "team-agent-effort-label";
    effortLabel.textContent = "Thinking effort";
    const efforts = document.createElement("div");
    efforts.className = "team-agent-efforts";
    efforts.setAttribute("role", "group");
    efforts.setAttribute("aria-label", `${name} thinking effort`);
    const status = document.createElement("p");
    status.className = "team-agent-settings-status";
    status.setAttribute("role", "status");
    const error = document.createElement("p");
    error.className = "team-agent-settings-error";
    error.setAttribute("role", "alert");
    popover.append(modelLabel, options, effortLabel, efforts, status, error);

    const control = { id, gear, popover, modelInput, options, efforts, status, error, config: undefined };
    const submit = (model, effort) => {
      if (!model || !effort || modelInput.readOnly) return;
      void save(id, { model, effort }, gear);
    };
    gear.addEventListener("click", (event) => {
      event.stopPropagation();
      const open = active !== control;
      close();
      if (!open) return;
      active = control;
      popover.hidden = false;
      gear.setAttribute("aria-expanded", "true");
      position();
      modelInput.focus({ preventScroll: true });
    });
    modelInput.addEventListener("input", () => populateOptions(control));
    modelInput.addEventListener("focus", () => { modelInput.select(); populateOptions(control); });
    modelInput.addEventListener("keydown", (event) => {
      if (modelInput.readOnly) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const items = [...options.querySelectorAll('[role="option"]')];
        if (!items.length) return;
        const selected = items.findIndex((item) => item.getAttribute("aria-selected") === "true");
        const nextIndex = selected < 0 ? (event.key === "ArrowDown" ? 0 : items.length - 1)
          : (selected + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        const next = items[nextIndex];
        items.forEach((item) => item.setAttribute("aria-selected", String(item === next)));
        modelInput.setAttribute("aria-activedescendant", next.id);
      }
      if (event.key === "Enter") {
        event.preventDefault();
        (options.querySelector('[aria-selected="true"]') ?? options.querySelector('[role="option"]'))?.click();
      }
    });
    options.addEventListener("click", (event) => {
      const option = event.target.closest('[role="option"]');
      if (!option) return;
      const choice = modelChoices?.find(({ key }) => key === option.dataset.key);
      modelInput.value = choice?.label ?? "";
      modelInput.dataset.key = option.dataset.key;
      options.hidden = true;
      modelInput.setAttribute("aria-expanded", "false");
      const currentEffort = control.config?.effort;
      const effort = choice?.efforts.includes(currentEffort) ? currentEffort : choice?.efforts[0];
      submit(option.dataset.key, effort);
    });
    efforts.addEventListener("click", (event) => {
      const effort = event.target.closest("button");
      if (!effort || effort.disabled || effort.getAttribute("aria-pressed") === "true") return;
      submit(control.config?.model, effort.value);
    });
    controls.set(id, control);
    wrapper.append(gear, popover);
  }

  function render({ roles, settings, modelChoices: choices, phase, pending, disconnected, actionError }) {
    if (!settings || !Array.isArray(choices)) return;
    modelChoices = choices;
    const beforeStart = phase === "idle";
    const editable = beforeStart && !pending && !disconnected;
    for (const role of roles ?? []) {
      const control = controls.get(role.id);
      if (!control) continue;
      const { gear, modelInput, options, efforts, status, error } = control;
      const config = role.model ? { model: role.model, effort: role.effort } : settings[role.id];
      control.config = config;
      const choice = choices.find(({ key }) => key === config?.model);
      if (!editable || document.activeElement !== modelInput || modelInput.dataset.key !== config?.model) modelInput.value = choice?.label ?? config?.model ?? "Unavailable model";
      modelInput.dataset.key = config?.model ?? "";
      const levels = choice?.efforts ?? [];
      if (efforts.childElementCount !== levels.length || levels.some((level, index) => level !== efforts.children[index]?.value)) {
        efforts.replaceChildren(...levels.map((effort) => {
          const button = document.createElement("button");
          button.type = "button";
          button.value = effort;
          button.textContent = effort === "xhigh" ? "Extra high" : effort[0].toUpperCase() + effort.slice(1);
          return button;
        }));
      }
      for (const button of efforts.children) {
        button.setAttribute("aria-pressed", String(button.value === config?.effort));
        button.disabled = !editable || levels.length < 2;
      }
      gear.disabled = disconnected;
      modelInput.readOnly = !editable;
      if (!editable) {
        options.hidden = true;
        modelInput.setAttribute("aria-expanded", "false");
      }
      const action = beforeStart ? "Configure" : "View";
      gear.setAttribute("aria-label", `${action} ${role.name} model and effort`);
      gear.title = disconnected ? "Disconnected; role settings unavailable" : `${action} ${role.name}`;
      status.textContent = disconnected ? "Disconnected." :
        `${choice?.label ?? "Model unavailable"} · ${config?.effort ?? "No effort"} effort${beforeStart ? "" : " — locked after team start."}`;
      error.textContent = active === control && actionError || role.settingsFallback || "";
    }
    if (disconnected) close();
    position();
  }

  return { attach, render, close };
}
