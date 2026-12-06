// The dashboard supplies the project and the opaque chat scope; the server verifies the scope.
export function mountDashboardGit(window, { api, chatScope }) {
  const { document, navigator } = window;
  const $ = id => document.getElementById(id);
  const dialog = $("git-graph-dialog"), history = $("git-history"), detail = $("git-detail");
  const more = $("git-more"), controls = $("git-controls"), graphBody = $("git-body");
  const views = $("git-views"), closeButton = $("git-close");
  const graphTab = $("git-view-graph"), worktreesTab = $("git-view-worktrees");
  const graphView = $("git-graph-view"), worktreesView = $("git-worktrees-view");
  const branchTrigger = $("git-branch-trigger"), branchOptions = $("git-branch-options"), branchSearch = $("git-branch-search");
  const branchCopy = $("git-branch-copy-current");
  const worktreeControls = $("git-worktree-controls"), worktreeStatus = $("git-worktrees-status");
  const worktreeSearch = $("git-worktree-search"), worktreeDetail = $("git-worktree-detail");
  const branchPicker = branchTrigger.closest(".git-branch-picker");
  const branchResults = $("git-branch-results");
  const branchTabs = ["local", "remote"].map(kind => ({ kind, tab: $(`git-branch-${kind}`), panel: $(`git-branch-${kind}-results`) }));

  let cwd = "", snapshot = "", repo, branches = [], selectedBranch;
  let activeBranchTab = branchTabs[0];
  let view = "", next = null, commits = [], selectedCommit;
  // Branch history and repository generations, with separate lifetimes for details,
  // the Worktrees tab, and the most recent clipboard operation.
  let epoch = 0, selection = 0, worktreeRequest = 0, worktreeSelection = 0, worktreeFileSelection = 0, copyRequest = 0;
  let registeredWorktrees = [], selectedWorktree = null, worktreeView = "";
  const isCurrent = generation => generation === epoch && dialog.open;
  const isSelection = (generation, selected) => isCurrent(generation) && selected === selection;
  const call = (action, params = {}) => api("/api/dashboard/git", { cwd, action, ...(chatScope ? { chatScope } : {}), ...params });
  const state = message => { $("git-state").textContent = message; };
  const error = (message = "") => { $("git-error").textContent = message; };
  const copyStatus = (message = "") => { $("git-copy-status").textContent = message; };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function button(label, className) { const b = el("button", className, label); b.type = "button"; return b; }
  function clearCopy() { ++copyRequest; copyStatus(); }
  async function copy(value) {
    const generation = epoch, selected = selection, request = ++copyRequest;
    copyStatus();
    let message;
    try { await navigator.clipboard.writeText(value); message = `Copied ${value}.`; }
    catch { message = `Couldn’t copy ${value}.`; }
    if (request === copyRequest && isSelection(generation, selected)) copyStatus(message);
  }

  function resetHistory() {
    ++epoch; ++selection; view = ""; next = null; commits = []; selectedCommit = undefined;
    more.hidden = true; more.disabled = false; error(); clearCopy();
    history.replaceChildren();
    detail.replaceChildren(el("p", "meta", "Select a commit to inspect its changed files."));
  }
  function closeBranchPicker(restoreFocus = false) {
    branchOptions.hidden = true;
    branchTrigger.setAttribute("aria-expanded", "false");
    if (restoreFocus && worktreesView.hidden) branchTrigger.focus();
  }
  function clearDialog() {
    cwd = ""; snapshot = ""; repo = undefined; branches = []; selectedBranch = undefined;
    ++worktreeRequest; ++worktreeSelection; ++worktreeFileSelection; registeredWorktrees = []; selectedWorktree = null; worktreeView = ""; resetHistory();
    closeBranchPicker();
    views.hidden = controls.hidden = graphBody.hidden = worktreeControls.hidden = true;
    worktreeSearch.value = "";
    $("git-worktrees-list").replaceChildren(); worktreeStatus.textContent = "";
    worktreeDetail.replaceChildren(el("p", "meta", "Select a registered worktree to inspect its local changes."));
    for (const { panel } of branchTabs) panel.replaceChildren();
  }
  function close() {
    clearDialog();
    if (dialog.open) dialog.close();
  }

  function filteredBranches() {
    const query = branchSearch.value.trim().toLocaleLowerCase();
    return branches.filter(record => record.kind === activeBranchTab.kind && record.name.toLocaleLowerCase().includes(query));
  }
  function renderBranches() {
    const matching = filteredBranches();
    const list = el("ul", "git-branch-list");
    for (const record of matching) {
      const row = el("li", "git-branch-result");
      const choice = button(record.name, "git-branch-choice");
      choice.setAttribute("aria-label", record.name);
      if (record.key === selectedBranch?.key) choice.setAttribute("aria-current", "true");
      choice.addEventListener("click", () => selectBranch(record));
      row.append(choice); list.append(row);
    }
    activeBranchTab.panel.replaceChildren(...(matching.length ? [list] : []));
    $("git-branch-empty").hidden = matching.length > 0;
    branchResults.scrollTop = 0;
  }
  function showBranchTab(nextTab) {
    activeBranchTab = nextTab;
    for (const entry of branchTabs) {
      const active = entry === nextTab;
      entry.tab.setAttribute("aria-selected", String(active));
      entry.tab.tabIndex = active ? 0 : -1;
      entry.panel.hidden = !active;
      if (!active) entry.panel.replaceChildren();
    }
    renderBranches();
  }
  function selectBranch(record, restoreFocus = true) {
    if (!dialog.open || controls.hidden || graphView.hidden || !record || !branches.includes(record)) return;
    closeBranchPicker(restoreFocus);
    if (selectedBranch?.key === record.key) return;
    selectedBranch = record; resetHistory();
    branchTrigger.textContent = `Viewing: ${record.name}`;
    branchCopy.hidden = !record.copyable;
    if (record.key === (repo.defaultBranch || "HEAD")) view = repo.defaultView || "";
    if (repo.state === "unborn" && record.key === "HEAD") state("The current branch has no commits yet.");
    else void loadHistory(epoch);
  }

  async function loadHistory(generation, continuation = null) {
    state("Loading commit history…"); error(); more.disabled = true;
    try {
      const result = await call("history", { snapshot, ...(view ? { view } : { branch: selectedBranch.key }), ...(continuation ? { after: continuation } : {}) });
      if (!isCurrent(generation)) return;
      view = result.view; next = result.next;
      commits.push(...result.commits);
      renderHistory(result.hasMore, generation);
      more.hidden = !next;
      state(commits.length ? `${commits.length} commits loaded${next ? "; more history available" : result.historyLimit && result.hasMore ? "; history display limit reached" : ""}.` : "No commits in this branch.");
    } catch (e) { if (isCurrent(generation)) { state(""); error(e.message); } }
    finally { if (isCurrent(generation)) more.disabled = false; }
  }
  function renderHistory(hasMore, generation) {
    const commitIds = new Set(commits.map(c => c.id));
    const lanes = [], commitLanes = new Map(), edges = [];
    const vacant = () => { const lane = lanes.indexOf(null); return lane < 0 ? lanes.length : lane; };
    commits.forEach((c, row) => {
      let lane = lanes.findIndex(track => track?.id === c.id);
      if (lane < 0) { lane = vacant(); lanes[lane] = null; }
      commitLanes.set(c.id, lane); lanes[lane] = null;
      // Active lines cross unrelated rows on their own tracks. A first parent
      // inherits the commit's lane when possible; merge parents start new tracks.
      const continuing = lanes.slice();
      c.parents.forEach((parent, parentIndex) => {
        if (!commitIds.has(parent) && !hasMore) return;
        let target = lanes.findIndex(track => track?.id === parent);
        if (target < 0) {
          target = parentIndex === 0 ? lane : vacant();
          // Reserve the node's lane for the first parent, not a merge edge.
          if (parentIndex && target === lane) target = lanes.findIndex((track, index) => !track && index !== lane);
          if (target < 0) target = lanes.length;
          lanes[target] = { id: parent, merge: parentIndex > 0 };
        }
        edges.push({ from: lane, to: target, row, merge: parentIndex > 0 });
      });
      continuing.forEach((track, index) => { if (track) edges.push({ from: index, to: index, row, merge: track.merge }); });
    });
    const graphWidth = Math.max(42, lanes.length * 22 + 20);
    const graph = el("div", "git-commit-list"); graph.style.setProperty("--graph-width", `${graphWidth}px`);
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "git-edges"); svg.setAttribute("viewBox", `0 0 ${graphWidth} ${Math.max(1, commits.length) * 54}`); svg.style.height = `${Math.max(1, commits.length) * 54}px`; svg.style.width = `${graphWidth}px`; svg.setAttribute("aria-hidden", "true");
    edges.forEach(({ from, to, row, merge }) => {
      const line = document.createElementNS(svg.namespaceURI, "path");
      const x1 = 12 + from * 22, x2 = 12 + to * 22, y = row * 54 + 27;
      const end = Math.min(y + 54, commits.length * 54 - 2);
      line.setAttribute("d", from === to ? `M${x1} ${y} V${end}` : `M${x1} ${y} C${x1} ${y + 12},${x2} ${y + 10},${x2} ${y + 21} V${end}`);
      line.setAttribute("class", merge ? "git-edge merge" : "git-edge"); svg.append(line);
    });
    graph.append(svg);
    commits.forEach(c => {
      const row = el("div", "git-commit-row"); row.style.setProperty("--lane", String(commitLanes.get(c.id) ?? 0));
      const dot = el("span", "git-node"); dot.setAttribute("aria-hidden", "true");
      const choose = button("", "git-commit");
      choose.append(dot, el("span", "git-subject", c.subject || "(no subject)"), el("code", "", c.shortHash), el("span", "meta git-author", c.author));
      choose.setAttribute("aria-label", `${c.subject || "No subject"}, ${c.shortHash}, ${c.author}`);
      choose.setAttribute("aria-pressed", String(selectedCommit === c.id));
      choose.addEventListener("click", () => {
        if (!choose.isConnected || !isCurrent(generation)) return;
        history.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
        selectedCommit = c.id; choose.setAttribute("aria-pressed", "true");
        clearCopy(); void loadFiles(c, generation, ++selection);
      });
      row.append(choose); graph.append(row);
    });
    const scrollTop = history.scrollTop;
    const restoreFocus = history.contains(document.activeElement) ? [...history.querySelectorAll(".git-commit")].indexOf(document.activeElement) : -1;
    history.replaceChildren(graph); history.scrollTop = scrollTop;
    if (!graphView.hidden && restoreFocus >= 0) graph.querySelectorAll(".git-commit")[restoreFocus]?.focus({ preventScroll: true });
  }

  async function loadFiles(commit, generation, selected) {
    detail.replaceChildren(el("p", "git-state", "Loading committed files…"));
    try {
      const result = await call("files", { snapshot, view, commit: commit.id });
      if (!isSelection(generation, selected)) return;
      detail.replaceChildren(el("h3", "git-detail-title", commit.subject || commit.shortHash));
      detail.append(el("p", "meta", `${result.comparison === "first-parent" ? "Compared with first parent (merge commit)." : result.comparison === "root" ? "Initial commit (compared with empty tree)." : "Compared with parent."}`));
      const files = el("ul", "git-files");
      for (const file of result.files) {
        const li = el("li", "git-file"), choose = button(file.path, "git-file-name"), copyPath = button("Copy path", "git-copy-path");
        choose.setAttribute("aria-label", `Show diff for ${file.path}`);
        choose.setAttribute("aria-pressed", "false");
        choose.title = file.path;
        choose.addEventListener("click", () => {
          if (!files.isConnected || !isCurrent(generation)) return;
          files.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
          choose.setAttribute("aria-pressed", "true");
          clearCopy(); void loadDiff(file, generation, ++selection);
        });
        copyPath.setAttribute("aria-label", `Copy path ${file.path}`);
        copyPath.addEventListener("click", () => {
          if (files.isConnected && isCurrent(generation)) void copy(file.path);
        });
        li.append(choose, el("span", "meta", file.status), copyPath); files.append(li);
      }
      detail.append(files);
      if (result.limited) detail.append(el("p", "meta", "File list limit reached; additional changed paths are not shown."));
      if (!result.files.length) detail.append(el("p", "meta", "No changed files."));
    } catch (e) { if (isSelection(generation, selected)) detail.replaceChildren(el("p", "git-error-inline", e.message)); }
  }
  async function loadDiff(file, generation, selected) {
    detail.querySelector(".git-diff-panel")?.remove();
    const panel = el("section", "git-diff-panel");
    const box = el("pre", "git-diff", "Loading diff…");
    box.tabIndex = 0; box.setAttribute("aria-label", `Diff for ${file.path}`);
    panel.append(el("h4", "git-diff-heading", file.path), box); detail.append(panel);
    try {
      const result = await call("diff", { snapshot, file: file.id });
      if (!isSelection(generation, selected)) return;
      if (result.state !== "ready") { box.textContent = result.state === "binary" ? "Binary file; diff is not displayed." : result.state === "metadata-only" ? "This change has metadata but no safe text diff is available." : "Diff is too large to display."; return; }
      renderPatch(box, result.patch);
    } catch (e) { if (isSelection(generation, selected)) box.textContent = e.message; }
  }

  function showSection(worktrees) {
    graphTab.setAttribute("aria-pressed", String(!worktrees));
    worktreesTab.setAttribute("aria-pressed", String(worktrees));
    graphView.hidden = worktrees;
    worktreesView.hidden = !worktrees;
  }
  function showUnavailable(repoState) {
    if (repoState !== "missing" && repoState !== "not-repo") return false;
    // A confirmed diagnosis lasts until reopening, and supersedes pending Git work in either view.
    const restoreFocus = views.contains(document.activeElement);
    resetHistory(); closeBranchPicker();
    views.hidden = controls.hidden = graphBody.hidden = worktreeControls.hidden = true;
    const message = repoState === "missing" ? "Project directory is missing." : "This project is not a Git repository.";
    if (worktreesView.hidden) state(message);
    else worktreeStatus.textContent = message;
    if (restoreFocus) closeButton.focus();
    return true;
  }
  const worktreePurpose = item => item.description || "Task not recorded";
  const shellPath = path => typeof path === "string" && path.startsWith("/") && !/[\x00-\x1f\x7f-\x9f]/.test(path)
    ? `'${path.replace(/'/g, "'\\''")}'` : null;
  function matchingWorktrees() {
    const query = worktreeSearch.value.trim().toLocaleLowerCase();
    return registeredWorktrees.filter(item => [item.branch, item.path, item.folder, item.name, worktreePurpose(item)].some(value => value?.toLocaleLowerCase().includes(query)));
  }
  function worktreeCopyAction(label, command, current, confirmation = "Copied. Paste into your terminal and run.") {
    const actions = el("div", "git-worktree-diff-command");
    const copyCommand = button(label, "git-copy-path");
    const status = el("p", "meta"); status.setAttribute("role", "status");
    const manual = el("code", "git-worktree-path", command); manual.hidden = true;
    copyCommand.addEventListener("click", async () => {
      if (!current() || copyCommand.disabled) return;
      copyCommand.disabled = true;
      try {
        await navigator.clipboard.writeText(command);
        status.textContent = confirmation;
        manual.hidden = true;
      } catch {
        status.textContent = "Clipboard unavailable. Copy the command below.";
        manual.hidden = false;
      } finally { copyCommand.disabled = false; }
    });
    actions.append(copyCommand, status, manual);
    return actions;
  }
  function renderWorktreeChoices() {
    const list = $("git-worktrees-list"), empty = $("git-worktrees-empty"), matches = matchingWorktrees();
    list.replaceChildren();
    for (const item of matches) {
      const row = el("li", "git-worktree"), choice = button(item.name, "git-worktree-choice");
      choice.setAttribute("aria-label", `${item.name}, ${item.branch || "Detached HEAD"}, ${item.path}`);
      choice.setAttribute("aria-pressed", String(selectedWorktree?.path === item.path));
      if (item.branch !== item.name) choice.append(el("span", "meta", item.branch || "Detached HEAD"));
      choice.append(el("span", "meta git-worktree-purpose", worktreePurpose(item)), el("code", "git-worktree-path", item.path));
      choice.addEventListener("click", () => selectWorktree(item)); row.append(choice); list.append(row);
    }
    list.hidden = worktreeDetail.hidden = !matches.length;
    empty.hidden = registeredWorktrees.length === 0 || matches.length > 0;
    empty.textContent = "No registered worktrees match your search.";
  }
  async function selectWorktree(item) {
    if (!dialog.open || worktreesView.hidden || worktreeControls.hidden || !registeredWorktrees.includes(item)) return;
    selectedWorktree = item; worktreeView = ""; clearCopy();
    const request = ++worktreeSelection, generation = epoch; ++worktreeFileSelection;
    const current = () => isCurrent(generation) && request === worktreeSelection && selectedWorktree === item && !worktreesView.hidden;
    renderWorktreeChoices();
    const header = [el("h3", "git-detail-title", item.name), el("p", "meta", item.branch || "Detached HEAD"), el("code", "git-worktree-path", item.path), el("p", "git-worktree-purpose", worktreePurpose(item))];
    const target = shellPath(item.path);
    if (target) header.push(worktreeCopyAction("Copy worktree diff command", `cd -- ${target} && git diff HEAD --`, current));
    const loading = el("p", "git-state", "Loading local changes…");
    worktreeDetail.replaceChildren(...header, loading);
    try {
      const result = await call("worktree-status", { worktree: item.path });
      if (!current()) return;
      if (result.state !== "ready") throw new Error("Worktree changes are unavailable.");
      worktreeView = result.view;
      const from = shellPath(result.removalFrom);
      if (from && target && !item.primary && item.branch && !result.limited && !result.files.length) {
        const actions = worktreeCopyAction("Copy removal command", `git -C ${from} worktree remove -- ${target}`, current, "Copied. Confirm the checkout is still the one you want and isn’t in use before running this in your terminal.");
        actions.append(el("p", "meta", "Copies a Git command. It does not remove anything here."));
        loading.before(actions);
      }
      const groups = ["staged", "unstaged", "untracked"];
      const sections = groups.map(kind => {
        const files = result.files.filter(file => file.kind === kind);
        const section = el("section", "git-change-group"); section.append(el("h4", "", ({ staged: "Staged", unstaged: "Unstaged", untracked: "Untracked" })[kind]));
        if (!files.length) section.append(el("p", "meta", `No ${kind} files.`));
        else {
          const list = el("ul", "git-files");
          for (const file of files) {
            const li = el("li", "git-file"), choose = button(file.path, "git-file-name");
            choose.setAttribute("aria-label", `Show ${kind} patch for ${file.path}`); choose.setAttribute("aria-pressed", "false");
            li.append(choose, el("span", "meta", file.status)); list.append(li);
            choose.addEventListener("click", () => {
              if (!current() || !list.isConnected) return;
              worktreeDetail.querySelectorAll('.git-file-name[aria-pressed="true"]').forEach(node => node.setAttribute("aria-pressed", "false")); choose.setAttribute("aria-pressed", "true");
              void loadWorktreeSelection(file, kind, item, result.view, generation, ++worktreeFileSelection, "patch");
            });
          }
          section.append(list);
        }
        return section;
      });
      loading.replaceWith(...sections);
      if (!result.files.length) worktreeDetail.append(el("p", "git-state", "Working tree is clean."));
      if (result.limited) worktreeDetail.append(el("p", "meta", "Change list limit reached; additional paths are not shown."));
    } catch (e) { if (current()) loading.replaceWith(el("p", "git-error-inline", e.message)); }
  }
  async function loadWorktreeSelection(file, kind, item, viewId, generation, request, mode) {
    worktreeDetail.querySelector(".git-diff-panel")?.remove();
    const panel = el("section", "git-diff-panel");
    const current = () => isCurrent(generation) && selectedWorktree === item && !worktreesView.hidden && panel.isConnected;
    const sideLabel = kind === "staged" ? "Index" : "Working copy";
    const heading = el("h4", "git-diff-heading", `${kind[0].toUpperCase()}${kind.slice(1)} · ${mode === "contents" ? `${sideLabel} · ` : ""}${file.path}`);
    const controls = el("div", "git-content-controls");
    const patchButton = button("Patch", "git-content-mode");
    const contentsButton = button("File contents", "git-content-mode");
    const showContents = file.canRequestContents === true;
    contentsButton.hidden = !showContents;
    const box = el("pre", "git-diff", mode === "contents" ? "Loading file contents…" : "Loading diff…");
    box.tabIndex = 0; box.setAttribute("aria-label", `${mode === "contents" ? "File contents" : "Diff"} for ${file.path}, ${kind}`);
    const setMode = (nextMode, token) => {
      patchButton.setAttribute("aria-pressed", String(nextMode === "patch"));
      contentsButton.setAttribute("aria-pressed", String(nextMode === "contents"));
      box.setAttribute("aria-label", `${nextMode === "contents" ? "File contents" : "Diff"} for ${file.path}, ${kind}`);
      heading.textContent = `${kind[0].toUpperCase()}${kind.slice(1)} · ${nextMode === "contents" ? `${sideLabel} · ` : ""}${file.path}`;
      box.textContent = nextMode === "contents" ? "Loading file contents…" : "Loading diff…";
      void fetchWorktreeMode(nextMode, token);
    };
    const fetchWorktreeMode = async (nextMode, token) => {
      const isModeCurrent = () => current() && token === worktreeFileSelection;
      try {
        const result = await call(nextMode === "contents" ? "worktree-contents" : "worktree-diff", { worktree: item.path, view: viewId, file: file.id });
        if (!isModeCurrent()) return;
        if (nextMode === "contents") {
          if (result.state === "ready") box.textContent = result.text === "" ? "(Empty file)" : result.text;
          else box.textContent = result.state === "binary" ? "Binary file; contents are not displayed." : result.state === "too-large" ? "File is too large to display." : result.state === "metadata-only" ? "File contents are unavailable for this change." : "File contents are unavailable.";
        } else {
          if (result.state !== "ready") { box.textContent = result.state === "binary" ? "Binary file; diff is not displayed." : result.state === "metadata-only" ? "This change has metadata but no safe text diff is available." : result.state === "too-large" ? "Diff is too large to display." : "Diff is unavailable."; return; }
          renderPatch(box, result.patch);
        }
      } catch (e) { if (isModeCurrent()) box.textContent = e.message; }
    };
    patchButton.setAttribute("aria-pressed", String(mode === "patch"));
    contentsButton.setAttribute("aria-pressed", String(mode === "contents"));
    patchButton.addEventListener("click", () => { if (!current() || mode === "patch") return; mode = "patch"; const token = ++worktreeFileSelection; setMode(mode, token); });
    contentsButton.addEventListener("click", () => { if (!current() || !showContents || mode === "contents") return; mode = "contents"; const token = ++worktreeFileSelection; setMode(mode, token); });
    controls.append(patchButton, contentsButton);
    panel.append(heading, controls, box); worktreeDetail.append(panel);
    void fetchWorktreeMode(mode, request);
  }
  function renderPatch(box, patch) {
    box.replaceChildren(); let oldNo = 0, newNo = 0, oldLeft = 0, newLeft = 0;
    const fragment = document.createDocumentFragment();
    for (const line of patch.replace(/\n$/, "").split("\n")) {
      const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (match) { oldNo = Number(match[1]); oldLeft = Number(match[2] ?? 1); newNo = Number(match[3]); newLeft = Number(match[4] ?? 1); fragment.append(el("span", "diff-hunk", line)); continue; }
      const marker = line[0], oldRow = oldLeft > 0 && (marker === " " || marker === "-"), newRow = newLeft > 0 && (marker === " " || marker === "+");
      const type = oldRow && marker === "-" ? "deleted" : newRow && marker === "+" ? "added" : "";
      const row = el("span", `diff-line ${type}`); row.append(el("span", "diff-ln", oldRow ? String(oldNo++) : ""), el("span", "diff-ln", newRow ? String(newNo++) : ""), document.createTextNode(line));
      if (oldRow) oldLeft--; if (newRow) newLeft--; fragment.append(row);
    }
    box.append(fragment);
  }

  function showWorktreeChoices() {
    const count = registeredWorktrees.length;
    worktreeStatus.textContent = count ? `${count} registered ${count === 1 ? "worktree" : "worktrees"}. Select one to inspect changes.` : "No registered worktrees.";
    if (!count) return;
    renderWorktreeChoices();
    worktreeControls.hidden = false;
    if (document.activeElement === worktreesTab) worktreeSearch.focus();
    if (selectedWorktree) void selectWorktree(selectedWorktree);
  }
  async function showWorktrees() {
    if (!dialog.open || views.hidden || !worktreesView.hidden) return;
    clearCopy(); showSection(true);
    // Safari pointer clicks need not focus the button; start the handoff here.
    worktreesTab.focus();
    if (registeredWorktrees.length) { showWorktreeChoices(); return; }
    const request = ++worktreeRequest, generation = epoch;
    const current = () => request === worktreeRequest && isCurrent(generation) && !worktreesView.hidden;
    worktreeControls.hidden = true;
    const list = $("git-worktrees-list");
    list.hidden = true; list.replaceChildren(); worktreeStatus.textContent = "Loading worktrees…";
    try {
      const result = await call("worktrees");
      if (!current()) return;
      if (showUnavailable(result?.state)) return;
      if (result?.state !== "ready") throw new Error("Unexpected response while loading worktrees.");
      registeredWorktrees = result.worktrees.map(record => {
        const folders = record.path.split(/[\\/]/).filter(Boolean), folder = folders.at(-1) || record.path;
        return { ...record, folder, name: record.primary ? "Main checkout" : record.taskName || record.branch || (folder === "workspace" ? folders.at(-2) : folder) || record.path };
      });
      showWorktreeChoices();
    } catch (e) { if (current()) worktreeStatus.textContent = e.message; }
  }

  async function open(project) {
    if (!project || (dialog.open && cwd === project)) return;
    close(); cwd = project;
    const generation = epoch;
    $("git-context").textContent = cwd; state("Loading repository…");
    showSection(false); dialog.showModal();
    try {
      const result = await call("repo");
      if (!isCurrent(generation)) return;
      if (showUnavailable(result?.state)) return;
      if (result?.state !== "ready" && result?.state !== "unborn") throw new Error("Unexpected response while loading the repository.");
      repo = result; snapshot = repo.snapshot || "";
      if (repo.detached || repo.state === "unborn") {
        const headLabel = repo.detached ? `Detached HEAD (${repo.head})` : `${repo.current ?? "HEAD"}`;
        branches.push({ name: headLabel, key: "HEAD", kind: "local", copyable: repo.state === "unborn" && !!repo.current });
      }
      for (const branch of repo.branches) branches.push({ name: branch.name, key: branch.key, kind: branch.kind, copyable: true });
      const checkout = repo.checkout;
      const checkoutRef = checkout?.branch || (checkout?.detached ? `detached HEAD (${checkout.head})` : "");
      $("git-current").replaceChildren("Main project checkout: ", ...(checkoutRef
        ? [el("strong", "git-checkout-ref", checkoutRef), checkout.path ? ` · ${checkout.path}` : ""]
        : [checkout?.path || "state unavailable"]));
      const chat = repo.chatWorktree;
      $("git-chat-worktree").textContent = chat?.path ? `Active chat worktree: ${chat.path} · ${chat.detached ? `detached HEAD (${chat.head || "unknown"})` : chat.branch || "branch unknown"}` : chat?.state === "unavailable" || chatScope ? "Active chat worktree: unavailable (no recorded worktree)" : "No active chat context; project only.";
      views.hidden = controls.hidden = graphBody.hidden = false;
      state("");
      const initial = repo.defaultBranch || "HEAD";
      selectBranch(branches.find(record => record.key === initial) || branches.find(record => record.key === "HEAD") || branches[0], false);
    } catch (e) { if (isCurrent(generation)) { state(""); error(e.message); } }
  }

  branchTabs.forEach((entry, index) => {
    entry.tab.addEventListener("click", () => {
      if (activeBranchTab !== entry) showBranchTab(entry);
      entry.tab.focus();
    });
    entry.tab.addEventListener("keydown", event => {
      const nextIndex = event.key === "Home" ? 0 : event.key === "End" ? branchTabs.length - 1
        : event.key === "ArrowLeft" ? (index - 1 + branchTabs.length) % branchTabs.length
        : event.key === "ArrowRight" ? (index + 1) % branchTabs.length : -1;
      if (nextIndex < 0) return;
      event.preventDefault();
      const nextTab = branchTabs[nextIndex];
      if (activeBranchTab !== nextTab) showBranchTab(nextTab);
      nextTab.tab.focus();
    });
  });
  branchSearch.addEventListener("input", renderBranches);
  branchSearch.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
    const matches = filteredBranches();
    if (matches.length === 1) { event.preventDefault(); selectBranch(matches[0]); }
  });
  branchTrigger.addEventListener("click", () => {
    if (!dialog.open || controls.hidden) return;
    if (!branchOptions.hidden) { closeBranchPicker(); return; }
    branchOptions.hidden = false; branchTrigger.setAttribute("aria-expanded", "true");
    branchSearch.value = "";
    showBranchTab(branchTabs.find(entry => entry.kind === selectedBranch?.kind) || branchTabs[0]);
    branchSearch.focus();
  });
  branchOptions.addEventListener("keydown", event => {
    if (event.key === "Escape") { event.preventDefault(); closeBranchPicker(true); }
  });
  branchCopy.addEventListener("click", () => {
    if (dialog.open && selectedBranch?.copyable) void copy(selectedBranch.name);
  });
  closeButton.addEventListener("click", close);
  dialog.addEventListener("click", event => {
    if (!branchOptions.hidden && !branchPicker.contains(event.target)) {
      closeBranchPicker(branchOptions.contains(document.activeElement));
    }
  });
  dialog.addEventListener("cancel", event => {
    event.preventDefault();
    if (worktreesView.hidden && !branchOptions.hidden) closeBranchPicker(true);
    else close();
  });
  // A native close event can arrive after a newer showModal(). Do not reset that opening.
  dialog.addEventListener("close", () => { if (!dialog.open && cwd) clearDialog(); });
  graphTab.addEventListener("click", () => {
    if (!dialog.open || views.hidden || worktreesView.hidden) return;
    ++worktreeRequest; ++worktreeSelection; ++worktreeFileSelection; showSection(false);
  });
  worktreesTab.addEventListener("click", () => void showWorktrees());
  worktreeSearch.addEventListener("input", renderWorktreeChoices);
  worktreeSearch.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
    const matches = matchingWorktrees();
    if (matches.length === 1) { event.preventDefault(); selectWorktree(matches[0]); }
  });
  more.addEventListener("click", () => { if (dialog.open && next && !more.disabled) void loadHistory(epoch, next); });

  return { open, projectChanged: project => { if (cwd && cwd !== project) close(); } };
}
