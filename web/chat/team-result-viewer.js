const fileStatusLabels = { A: "Added", M: "Modified", D: "Deleted", R: "Renamed", C: "Copied", T: "Type changed" };

export function mountTeamResultViewer(window) {
  const { document } = window;
  const $ = id => document.getElementById(id);
  const list = $("team-result-files"), pane = $("team-result-diff"), heading = $("team-diff-heading");
  const fileCount = $("team-result-file-count"), truncatedNote = $("team-result-truncated");
  let files = [], buttons = [], selectedIndex = -1;
  let source = "", hasChanges = false;
  let displayedPath, displayedPatch, displayedEmpty;

  function renderDiff() {
    const selected = files[selectedIndex];
    const path = selected?.path ?? "File diff";
    const { start, end } = selected ?? {};
    // Only backend-verified character ranges may associate a file with patch text.
    const hasRange = Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= source.length;
    const patch = hasRange ? source.slice(start, end) : "";
    const empty = selected ? "" : hasChanges ? "Changed-file metadata is unavailable for this result; no file diff can be safely associated." : "No changes to display.";
    if (path === displayedPath && patch === displayedPatch && empty === displayedEmpty) return;
    displayedPath = path; displayedPatch = patch; displayedEmpty = empty;
    heading.textContent = path;
    if (empty) { pane.textContent = empty; return; }
    if (!patch || /^(?:Binary files .* differ|GIT binary patch)$/m.test(patch)) {
      pane.textContent = "No displayable text patch is available for this file (it may be binary or outside the preview).";
      return;
    }
    const lines = document.createElement("div");
    lines.className = "team-diff-lines";
    let oldLine = 0, newLine = 0, inHunk = false;
    for (let line of patch.replace(/\n$/, "").split("\n")) {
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
    if (lines.childElementCount) pane.replaceChildren(lines);
    else pane.textContent = "No text diff is available for this file (metadata-only change).";
  }

  function select(index) {
    if (index !== selectedIndex) {
      buttons[selectedIndex]?.setAttribute("aria-selected", "false");
      selectedIndex = index;
      buttons[index].setAttribute("aria-selected", "true");
      renderDiff();
    }
    buttons[index].focus({ preventScroll: true });
  }

  function fileButton({ status, path }, index) {
    const button = document.createElement("button");
    button.type = "button"; button.className = "team-file-button"; button.setAttribute("role", "option");
    button.setAttribute("aria-selected", String(index === selectedIndex));
    const label = fileStatusLabels[status];
    if (label) button.setAttribute("aria-label", `${label}: ${path}`);
    const badge = document.createElement("span"), name = document.createElement("span");
    badge.className = "team-file-status";
    badge.dataset.status = status;
    badge.textContent = status;
    name.textContent = path;
    button.append(badge, " ", name);
    button.addEventListener("click", () => { if (buttons[index] === button) select(index); });
    return button;
  }

  list.addEventListener("keydown", event => {
    if (!buttons.length || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const current = buttons.indexOf(document.activeElement);
    const index = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 :
      Math.max(0, Math.min(buttons.length - 1, (current < 0 ? 0 : current) + (event.key === "ArrowDown" ? 1 : -1)));
    select(index);
  });

  return {
    reset() {
      files = []; buttons = []; selectedIndex = -1; source = ""; hasChanges = false;
      displayedPath = displayedPatch = displayedEmpty = undefined;
      fileCount.textContent = ""; truncatedNote.hidden = true; list.hidden = true;
      list.replaceChildren(); heading.textContent = "Select a file to review"; pane.textContent = "No changes to display.";
    },
    render(result) {
      const next = Array.isArray(result.changedFiles) ? result.changedFiles.map(({ key, path, status, start, end }) => ({
        key: String(key), path: String(path), status: status === "?" ? "A" : String(status || "M"), start, end,
      })) : [];
      const previousKey = files[selectedIndex]?.key;
      const sameList = files.length === next.length && next.every(({ key, path, status }, index) =>
        key === files[index].key && path === files[index].path && status === files[index].status);
      files = next;
      source = String(result.diff || "");
      hasChanges = Boolean(result.files);
      const count = files.length;
      const countLabel = count ? (result.truncated ? `${count} shown` : `${count} ${count === 1 ? "file" : "files"}`) : "";
      if (fileCount.textContent !== countLabel) fileCount.textContent = countLabel;
      truncatedNote.hidden = !result.truncated;
      list.hidden = !count;
      // A fresh Teams snapshot can carry the same file list or update only the patch ranges.
      if (!sameList) {
        const restoreFocus = list.contains(document.activeElement);
        const index = files.findIndex(({ key }) => key === previousKey);
        selectedIndex = index < 0 && count ? 0 : index;
        buttons = files.map(fileButton);
        list.replaceChildren(...buttons);
        if (restoreFocus) buttons[selectedIndex]?.focus({ preventScroll: true });
      }
      renderDiff();
    },
  };
}
