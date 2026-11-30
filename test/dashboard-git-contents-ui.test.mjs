import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate as flush } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { mountDashboardGit } from "../web/dashboard-git.js";

const html = await readFile(new URL("../web/dashboard.html", import.meta.url), "utf8");
const project = "/work/main-checkout", linked = "/work/linked-chat";
const repo = { state: "ready", snapshot: "snapshot", defaultBranch: "main", defaultView: "main-view", checkout: { path: project, branch: "main" }, branches: [{ name: "main", key: "main", kind: "local" }] };

test("Worktrees defaults to a line-numbered patch and loads selected-side file contents on demand", async t => {
  const { window } = new JSDOM(html); t.after(() => window.close());
  const { document } = window, $ = id => document.getElementById(id), pending = [];
  const dialog = $("git-graph-dialog"); dialog.showModal = () => { dialog.open = true; }; dialog.close = () => { dialog.open = false; };
  const git = mountDashboardGit(window, { api(path, body) { const d = Promise.withResolvers(); pending.push({ path, body, ...d }); return d.promise; } });
  const take = (action, args = {}) => { const r = pending.shift(); assert.ok(r); assert.equal(r.path, "/api/dashboard/git"); assert.equal(r.body.action, action); for (const [key, value] of Object.entries(args)) assert.equal(r.body[key], value); return r; };
  const opened = git.open(project); take("repo").resolve(repo); await opened;
  take("history").resolve({ view: "main-view", commits: [], next: null }); await flush();
  $("git-view-worktrees").click(); take("worktrees").resolve({ state: "ready", worktrees: [{ path: linked, branch: "feature/TICKET-42" }] }); await flush();
  $("git-worktrees-list").querySelector("button").click();
  take("worktree-status", { worktree: linked }).resolve({ state: "ready", view: "view-token", limited: false, files: [
    { id: "staged", path: "same.txt", kind: "staged", status: "M", canRequestContents: true },
    { id: "unstaged", path: "same.txt", kind: "unstaged", status: "M", canRequestContents: true },
    { id: "new", path: "new.js", kind: "untracked", status: "??", canRequestContents: true },
    { id: "deleted", path: "gone.txt", kind: "unstaged", status: "D", canRequestContents: false },
  ] }); await flush();
  const detail = $("git-worktree-detail"), names = [...detail.querySelectorAll(".git-file-name")];
  names[0].click();
  const patch = take("worktree-diff", { worktree: linked, view: "view-token", file: "staged" });
  assert.equal(detail.querySelector(".git-content-mode").textContent, "Patch");
  patch.resolve({ state: "ready", patch: "@@ -1 +1 @@\n-old staged\n+new staged\n" }); await flush();
  assert.deepEqual([...detail.querySelectorAll(".diff-line.added .diff-ln")].map(n => n.textContent), ["", "1"]);
  const modes = [...detail.querySelectorAll(".git-content-mode")]; assert.equal(modes[1].hidden, false);
  modes[1].click();
  const contents = take("worktree-contents", { worktree: linked, view: "view-token", file: "staged" });
  assert.match(detail.querySelector(".git-diff-heading").textContent, /Staged · Index · same\.txt/);
  contents.resolve({ state: "ready", text: "staged\u003cscript\u003e\n" }); await flush();
  assert.equal(detail.querySelector(".git-diff").textContent, "staged<script>\n", "contents are rendered literally, never as HTML");
  assert.equal(detail.querySelector(".git-diff script"), null);
  modes[0].click();
  const newPatch = take("worktree-diff", { worktree: linked, view: "view-token", file: "staged" });
  newPatch.resolve({ state: "ready", patch: "@@ -0,0 +1 @@\n+new file\n" }); await flush();
  names.find(button => button.textContent === "gone.txt").click();
  const deleted = take("worktree-diff", { worktree: linked, view: "view-token", file: "deleted" });
  deleted.resolve({ state: "ready", patch: "@@ -1 +0,0 @@\n-gone\n" }); await flush();
  assert.equal([...detail.querySelectorAll(".git-content-mode")].find(b => b.textContent === "File contents").hidden, true);
});

test("late contents responses are ignored after selection changes", async t => {
  const { window } = new JSDOM(html); t.after(() => window.close());
  const { document } = window, $ = id => document.getElementById(id), pending = [];
  const dialog = $("git-graph-dialog"); dialog.showModal = () => { dialog.open = true; }; dialog.close = () => { dialog.open = false; };
  const git = mountDashboardGit(window, { api(path, body) { const d = Promise.withResolvers(); pending.push({ body, ...d }); return d.promise; } });
  const take = action => { const r = pending.shift(); assert.ok(r); assert.equal(r.body.action, action); return r; };
  const opened = git.open(project); take("repo").resolve(repo); await opened; take("history").resolve({ view: "main-view", commits: [] }); await flush();
  $("git-view-worktrees").click(); take("worktrees").resolve({ state: "ready", worktrees: [{ path: linked }] }); await flush(); $("git-worktrees-list").querySelector("button").click();
  take("worktree-status").resolve({ state: "ready", view: "v", files: [{ id: "a", path: "a.txt", kind: "unstaged", canRequestContents: true }, { id: "b", path: "b.txt", kind: "unstaged", canRequestContents: true }] }); await flush();
  const files = [...$("git-worktree-detail").querySelectorAll(".git-file-name")]; files[0].click(); take("worktree-diff").resolve({ state: "ready", patch: "@@ -1 +1 @@\n-a\n+b\n" }); await flush();
  $("git-worktree-detail").querySelectorAll(".git-content-mode")[1].click(); const stale = take("worktree-contents");
  files[1].click(); const current = take("worktree-diff"); current.resolve({ state: "ready", patch: "@@ -1 +1 @@\n-x\n+y\n" }); await flush();
  stale.resolve({ state: "ready", text: "stale secret" }); await flush();
  assert.doesNotMatch($("git-worktree-detail").textContent, /stale secret/);
});
