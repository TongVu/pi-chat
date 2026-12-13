import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as flush, setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { constants as vmConstants, runInNewContext, Script } from "node:vm";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createChatPresence, createTeamPresence, listTeamStatuses } from "../src/chat-presence.ts";
import { startDashboard } from "../src/dashboard.ts";
import { browserFocusArgs, dashboardFocusArgs } from "../src/focus-browser.ts";
import { startChatServer } from "../src/server.ts";
import { registerSessionOwner } from "../src/session-owner.ts";

const tooltipScript = await readFile(new URL("../web/tooltips.js", import.meta.url), "utf8");
const saved = { id: "saved", cwd: "/work/project", path: "/private/transcripts/saved.jsonl", name: "Saved work", modified: new Date(), firstMessage: "Earlier conversation" };
const connect = (value) => {
  const url = new URL(value);
  const token = url.hash.slice(1);
  const headers = { Authorization: `Bearer ${token}`, Origin: url.origin, "Content-Type": "application/json" };
  return { url, token, request: (path, body) => fetch(url.origin + path, body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers }) };
};
function keepStreamOpen(response) {
  const reader = response.body.getReader();
  void (async () => { try { while (!(await reader.read()).done) {} } catch {} })();
  return reader;
}
async function waitFor(callback) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const value = await callback();
    if (value) return value;
    await delay(25);
  }
  assert.fail("Timed out waiting for dashboard state");
}

async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-dashboard-"));
  const presenceDir = join(dir, "live");
  const ownerDir = join(dir, "owners");
  const bookmarkDir = join(dir, "bookmarks");
  const settings = { list: async () => [saved], presenceDir, ownerDir, bookmarkDir, readQuota: async () => undefined, ...options };
  const server = await startDashboard(settings);
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });
  const client = connect(server.url);
  const sessions = async () => (await (await client.request("/api/dashboard")).json()).sessions;
  const action = (id, intent) => client.request("/api/open", { id, intent });
  return { ...client, presenceDir, ownerDir, sessions, action, server, settings };
}

test("dashboard serves shared tooltips at the existing static asset URLs", async (t) => {
  const dashboard = await fixture(t);
  const page = await fetch(dashboard.url.origin);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /img-src 'self';/);
  const crossSite = await fetch(dashboard.url.origin, { headers: { "Sec-Fetch-Site": "cross-site" } });
  assert.equal(crossSite.status, 403);
  const html = await page.text();
  assert.doesNotMatch(html, /\/tooltips\.(css|js)/);
  for (const [file, type, marker] of [["dashboard.js", "text/javascript", /function createTooltips/], ["dashboard.css", "text/css", /\.message-preview\s*\{/]]) {
    const asset = await fetch(`${dashboard.url.origin}/${file}`);
    assert.equal(asset.status, 200);
    assert.ok(asset.headers.get("content-type").startsWith(type));
    assert.match(await asset.text(), marker);
  }
});

test("Dashboard optional modules are served only at their allowlisted GET paths", async (t) => {
  const dashboard = await fixture(t);
  for (const file of ["dashboard-git.js", "dashboard-directory-picker.js"]) {
    const path = `/${file}`;
    const asset = await fetch(dashboard.url.origin + path);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.equal(asset.headers.get("x-content-type-options"), "nosniff");
    assert.match(asset.headers.get("content-security-policy"), /script-src 'self';/);
    assert.deepEqual(Buffer.from(await asset.arrayBuffer()), await readFile(new URL(`../web/${file}`, import.meta.url)));

    const crossSite = await fetch(dashboard.url.origin + path, { headers: { "Sec-Fetch-Site": "cross-site" } });
    assert.equal(crossSite.status, 403);
    const wrongOrigin = await fetch(dashboard.url.origin + path, { headers: { Origin: "https://other.example" } });
    assert.equal(wrongOrigin.status, 403);
    assert.equal((await dashboard.request(path, {})).status, 404, "a POST cannot serve the module even with a token");
    assert.equal((await dashboard.request(`/web${path}`)).status, 404, "the on-disk directory is not a public asset prefix");
  }
});

test("dashboard dismisses routine notices after five seconds without hiding errors or manual commands", async (t) => {
  const html = await readFile(new URL("../web/dashboard.html", import.meta.url), "utf8");
  const script = await readFile(new URL("../web/dashboard.js", import.meta.url), "utf8");
  const { window } = new JSDOM(html, { url: "http://127.0.0.1:3456/#dashboard-test", runScripts: "outside-only" });
  t.after(() => window.close());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  window.setTimeout = globalThis.setTimeout;
  window.clearTimeout = globalThis.clearTimeout;
  const $ = id => window.document.getElementById(id);
  let focusError = false;
  window.fetch = async (path) => {
    if (path.startsWith("/api/dashboard")) return Response.json({
      sessions: [{ ...saved, status: "saved", action: "manual-resume" }], canFocusTerminal: true,
    });
    if (path === "/api/focus-terminal") return focusError
      ? Response.json({ error: "Terminal unavailable." }, { status: 409 })
      : Response.json({ message: "Terminal focused." });
    assert.equal(path, "/api/open");
    return Response.json({ command: "pi --session saved.jsonl" });
  };
  window.eval(script);
  await flush();
  const click = async (id) => { $(id).click(); await flush(); };

  await click("refresh");
  t.mock.timers.tick(4000);
  await click("focus-terminal");
  t.mock.timers.tick(4999);
  assert.equal($("message").textContent, "Terminal focused.");
  assert.equal($("notice").hidden, false, "a replacement notice gets its own five seconds");
  t.mock.timers.tick(1);
  assert.equal($("notice").hidden, true);

  await click("refresh");
  $("dismiss").click();
  assert.equal($("notice").hidden, true, "the close button still hides a notice immediately");

  await click("refresh");
  focusError = true;
  await click("focus-terminal");
  t.mock.timers.tick(5000);
  assert.equal($("notice").hidden, false);
  assert.equal($("message").textContent, "Terminal unavailable.");

  await flush();
  await click("refresh");
  window.document.querySelector('button.open[data-id="saved"]').click();
  await flush();
  t.mock.timers.tick(5000);
  assert.equal($("notice").hidden, false);
  assert.equal($("manual").hidden, false);
  assert.equal($("command").value, "pi --session saved.jsonl");
});

test("Dashboard Git graph selects detached HEAD, connects pages, copies paths and numbers only hunk lines", async (t) => {
  const html = await readFile(new URL("../web/dashboard.html", import.meta.url), "utf8");
  const dashboardScript = new URL("../web/dashboard.js", import.meta.url);
  const script = await readFile(dashboardScript, "utf8");
  const dom = new JSDOM(html, { url: "http://127.0.0.1:3456/#dashboard-test", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { document, navigator, Event } = dom.window;
  const $ = id => document.getElementById(id);
  const dialog = $("git-graph-dialog");
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const otherProject = "/work/other-project";
  const selectProject = cwd => document.querySelector(`.project-heading[data-project="${cwd}"]`).click();
  let copied; let clipboardFailure = false; let clipboardDeferred;
  Object.defineProperty(navigator, "clipboard", { value: { writeText: path => {
    copied = path;
    if (clipboardFailure) return Promise.reject(new Error("clipboard unavailable"));
    return clipboardDeferred ?? Promise.resolve();
  } } });
  const commit = (id, parents = []) => ({ id, parents, shortHash: id, subject: id, author: "Fixture" });
  let gitRequests = 0;
  let worktreeRequests = 0;
  const { promise: page, resolve: finishPage } = Promise.withResolvers();
  dom.window.fetch = async (path, options) => {
    const response = json => ({ ok: true, json: async () => json });
    if (path === "/api/dashboard" || path === "/api/dashboard?refresh=1") {
      return response({ projects: [saved.cwd, otherProject], sessions: [], canFocusTerminal: path.endsWith("refresh=1") });
    }
    assert.equal(path, "/api/dashboard/git"); gitRequests++;
    const { action, after, view, branch, cwd } = JSON.parse(options.body);
    assert.equal(cwd, saved.cwd);
    if (action === "worktrees") {
      worktreeRequests++;
      return response({ state: "ready", worktrees: [{ path: cwd, primary: true, description: "Development checkout." }, { path: "/work/team-1/workspace" }] });
    }
    if (action === "repo") return response({ state: "ready", detached: true, head: "merge", snapshot: "s", defaultView: "head", checkout: { path: saved.cwd, detached: true, head: "merge" }, chatWorktree: null, branches: [{ name: "topic", key: "topic", kind: "local" }, { name: "feature/TICKET-42-ui", key: "local-ticket", kind: "local" }, { name: "origin/feature/TICKET-42-ui", key: "remote-ticket", kind: "remote" }] });
    if (action === "history" && after) return response(await page);
    if (action === "history" && branch === "topic") return response({ view: "topic", commits: [commit("side")] });
    if (action === "history" && branch === "remote-ticket") return response({ view: "remote", commits: [commit("remote") ] });
    if (action === "history") { assert.equal(view, "head"); return response({ view: "head", commits: [commit("merge", ["main", "side"])], next: "older", hasMore: true }); }
    if (action === "files") return response({ comparison: "first-parent", files: [{ path: "dir/file.txt", id: "file", status: "M" }] });
    assert.equal(action, "diff");
    return response({ state: "ready", patch: "--- a/dir/file.txt\n+++ b/dir/file.txt\n@@ -3,2 +3,2 @@\n--- old content\n+++ new content\n unchanged\n" });
  };
  new Script(`${tooltipScript}\n${script}`, {
    filename: fileURLToPath(dashboardScript), importModuleDynamically: vmConstants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  }).runInContext(dom.getInternalVMContext());
  await waitFor(() => document.querySelector(".project-heading"));
  assert.equal($("git-graph-open").hidden, true);
  selectProject(saved.cwd);
  assert.equal($("git-graph-open").hidden, false);
  assert.equal(gitRequests, 0);
  $("git-graph-open").click();
  await waitFor(() => document.querySelector(".git-commit"));
  assert.match($("git-branch-trigger").textContent, /Detached HEAD/);
  assert.match($("git-current").textContent, /Main project checkout: detached HEAD/);
  assert.equal($("git-current").querySelector("strong.git-checkout-ref").textContent, "detached HEAD (merge)");
  assert.equal($("git-chat-worktree").textContent, "No active chat context; project only.");
  $("git-branch-trigger").click();
  const branchSearch = $("git-branch-search");
  const searchFor = value => { branchSearch.value = value; branchSearch.dispatchEvent(new dom.window.Event("input", { bubbles: true })); };
  const pressEnter = options => branchSearch.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...options }));
  const requestsBeforeSearch = gitRequests;
  searchFor("no-such-ref"); pressEnter();
  assert.equal($("git-branch-empty").hidden, false);
  assert.equal(gitRequests, requestsBeforeSearch, "zero-match Enter does not change history");
  searchFor(""); pressEnter();
  assert.equal(document.querySelectorAll(".git-branch-choice").length, 3);
  assert.equal(gitRequests, requestsBeforeSearch, "multiple-match Enter does not change history");
  searchFor("ticket-42-ui");
  assert.equal(document.querySelector(".git-branch-choice").textContent, "feature/TICKET-42-ui");
  $("git-branch-remote").click();
  assert.equal(branchSearch.value, "ticket-42-ui");
  assert.equal(document.querySelector(".git-branch-choice").textContent, "origin/feature/TICKET-42-ui");
  branchSearch.focus();
  assert.equal(gitRequests, requestsBeforeSearch, "typing alone never changes history");
  pressEnter({ isComposing: true });
  assert.equal(gitRequests, requestsBeforeSearch, "IME Enter does not select a result");
  pressEnter();
  await waitFor(() => document.querySelector(".git-subject")?.textContent === "remote");
  assert.equal($("git-branch-options").hidden, true);
  assert.equal(document.activeElement, $("git-branch-trigger"), "keyboard selection returns focus to the trigger");
  assert.equal($("git-branch-trigger").textContent, "Viewing: origin/feature/TICKET-42-ui");
  const requestsBeforeCopy = gitRequests;
  $("git-branch-copy-current").click();
  await waitFor(() => $("git-copy-status").textContent === "Copied origin/feature/TICKET-42-ui.");
  assert.equal(copied, "origin/feature/TICKET-42-ui", "copy retains the full displayed remote-tracking name");
  assert.equal(gitRequests, requestsBeforeCopy, "copy never requests history");
  clipboardFailure = true; $("git-branch-copy-current").click();
  await waitFor(() => $("git-copy-status").textContent === "Couldn’t copy origin/feature/TICKET-42-ui.");
  assert.equal(gitRequests, requestsBeforeCopy, "failed copy still does not request history");
  clipboardFailure = false;
  $("git-branch-trigger").click(); searchFor("topic");
  const requestsBeforeEscape = gitRequests;
  branchSearch.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal($("git-branch-options").hidden, true);
  assert.equal(document.activeElement, $("git-branch-trigger"));
  assert.equal(gitRequests, requestsBeforeEscape, "Escape does not change history");
  const pendingCopy = Promise.withResolvers(); clipboardDeferred = pendingCopy.promise;
  $("git-branch-copy-current").click();
  assert.equal(copied, "origin/feature/TICKET-42-ui");
  $("git-branch-trigger").click(); $("git-branch-local").click(); searchFor("Detached HEAD");
  document.querySelector(".git-branch-choice").click();
  await waitFor(() => document.querySelector(".git-subject")?.textContent === "merge");
  assert.equal(document.activeElement, $("git-branch-trigger"), "click selection returns focus to the trigger");
  assert.equal($("git-branch-copy-current").hidden, true, "synthetic detached HEAD labels are not copied as branch names");
  assert.equal($("git-copy-status").textContent, "", "changing selection clears feedback for a pending copy");
  pendingCopy.resolve(); clipboardDeferred = undefined;
  await Promise.resolve();
  assert.equal($("git-copy-status").textContent, "", "completion of a stale clipboard request does not announce old-branch feedback");
  $("git-more").click();
  document.querySelector(".git-commit").click();
  (await waitFor(() => document.querySelector(".git-copy-path"))).click();
  await waitFor(() => $("git-copy-status").textContent);
  assert.equal(copied, "dir/file.txt");
  assert.equal(document.querySelector(".git-diff"), null);
  document.querySelector(".git-commit").focus();
  finishPage({ view: "head", commits: [commit("side", ["base"]), commit("main", ["base"]), commit("base")] });
  await waitFor(() => document.querySelectorAll(".git-commit").length === 4);
  assert.equal(document.activeElement, document.querySelector(".git-commit"));
  assert.equal(document.querySelectorAll(".git-edges").length, 1);
  assert.match(document.querySelector(".git-edge.merge").getAttribute("d"), /V81$/);
  assert.equal(document.querySelector(".git-commit").getAttribute("aria-pressed"), "true");
  document.querySelector(".git-file-name").click();
  const deleted = await waitFor(() => document.querySelector(".diff-line.deleted"));
  const numbers = row => [...row.querySelectorAll(".diff-ln")].map(node => node.textContent);
  assert.deepEqual(numbers(document.querySelector(".diff-line")), ["", ""]);
  assert.deepEqual(numbers(deleted), ["3", ""]);
  assert.deepEqual(numbers(document.querySelector(".diff-line.added")), ["", "3"]);
  $("git-branch-trigger").click();
  branchSearch.value = "topic"; branchSearch.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  document.querySelector('.git-branch-choice[aria-label="topic"]').click();
  await waitFor(() => document.querySelector(".git-subject")?.textContent === "side");
  assert.match($("git-current").textContent, /detached HEAD/);
  assert.equal(document.querySelector(".git-diff"), null);
  assert.equal(worktreeRequests, 0);
  $("git-view-worktrees").click();
  await waitFor(() => !$("git-worktrees-list").hidden);
  assert.equal($("git-graph-view").hidden, true);
  const rows = [...document.querySelectorAll(".git-worktree")];
  assert.deepEqual(rows.map(row => row.querySelector("code").textContent), [saved.cwd, "/work/team-1/workspace"]);
  assert.deepEqual(rows.map(row => row.querySelector(".git-worktree-purpose").textContent), ["Development checkout.", "Task not recorded"]);
  $("git-view-graph").click();
  assert.equal($("git-worktrees-view").hidden, true);
  assert.equal(document.querySelector(".git-subject").textContent, "side");

  $("refresh").click();
  await waitFor(() => $("message").textContent === "Dashboard refreshed.");
  assert.equal(dialog.open, true, "a same-project refresh leaves Git open");
  assert.equal(document.querySelector(".git-subject").textContent, "side");
  selectProject(otherProject);
  assert.equal(dialog.open, false, "switching projects closes Git");
  selectProject(saved.cwd);
  const requestsBeforeTransition = gitRequests;
  $("git-graph-open").click();
  selectProject(otherProject);
  selectProject(saved.cwd);
  await delay(0);
  assert.equal(gitRequests, requestsBeforeTransition, "returning to the same project does not revive an old open intent");
  assert.equal(dialog.open, false);
  $("git-graph-open").click();
  await waitFor(() => dialog.open);
  document.querySelector('[data-view="all"]').click();
  assert.equal(dialog.open, false, "leaving project view closes Git");
  assert.equal($("git-graph-open").hidden, true);
});

test("dashboard still loads sessions when an existing Pi listener serves unbundled assets", async (t) => {
  const html = await readFile(new URL("../web/dashboard.html", import.meta.url), "utf8");
  const script = await readFile(new URL("../web/dashboard.js", import.meta.url), "utf8");
  const dom = new JSDOM(html, { url: "http://127.0.0.1:3456/#older-listener", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  dom.window.fetch = async (path, { headers }) => {
    assert.equal(path, "/api/dashboard");
    assert.equal(headers.Authorization, "Bearer older-listener");
    return { ok: true, json: async () => ({ sessions: [{ ...saved, modified: +saved.modified, status: "saved", action: "resume" }] }) };
  };
  // Model the old listener's unprefixed script and missing optional sibling modules.
  new Script(script, {
    filename: fileURLToPath(new URL("./older-listener/dashboard.js", import.meta.url)),
    importModuleDynamically: vmConstants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  }).runInContext(dom.getInternalVMContext());
  const card = await waitFor(() => dom.window.document.querySelector(".card"));
  assert.equal(card.querySelector("h3").textContent, saved.name);
  assert.equal(card.querySelector("button").title, saved.name);
  assert.equal(card.querySelector(".bookmark"), null);
  assert.equal(dom.window.document.querySelector('[data-view="bookmarks"]').hidden, true);
  assert.equal(dom.window.document.getElementById("archive-view").hidden, true);
  assert.equal(dom.window.document.getElementById("create-chat").disabled, false);
  assert.deepEqual([...dom.window.document.querySelectorAll("#legend .codex-quota")].map((badge) => badge.hidden), [true, true]);
  dom.window.document.querySelector(".project-heading").click();
  dom.window.document.getElementById("git-graph-open").click();
  await waitFor(() => dom.window.document.getElementById("message").textContent.includes("Reload Pi and reopen the dashboard"));
  assert.equal(dom.window.document.getElementById("git-graph-dialog").open, false);
  const { document } = dom.window;
  document.getElementById("create-chat").click();
  await waitFor(() => /directory picker.*Reload Pi/.test(document.getElementById("message").textContent));
  assert.equal(document.getElementById("new-chat-dialog").open, false);
  document.getElementById("layout-compact").click();
  assert.equal(document.body.dataset.layout, "compact");
  const filter = document.getElementById("session-filter");
  filter.value = "no match";
  filter.dispatchEvent(new dom.window.Event("input"));
  assert.equal(document.querySelector(".card"), null);
  filter.value = "";
  filter.dispatchEvent(new dom.window.Event("input"));
  assert.equal(document.querySelector(".card h3").textContent, saved.name);
});

test("dashboard joins only validated Teams summaries without changing Main status", async (t) => {
  const dashboard = await fixture(t);
  const presence = createTeamPresence(() => dashboard.presenceDir, () => ({ id: saved.id }));
  t.after(() => presence.close());
  await presence.touch("working");
  const row = (await dashboard.sessions()).find(({ id }) => id === saved.id);
  assert.equal(row.teamStatus, "working");
  assert.equal(row.status, "saved");
  assert.equal(row.action, "manual-resume");
  assert.deepEqual(Object.keys(row).filter((key) => key.toLowerCase().includes("team")), ["teamStatus"]);
  assert.equal(JSON.stringify(row).includes("/private/transcripts"), false);
  await presence.touch("blocked");
  assert.equal((await dashboard.sessions()).find(({ id }) => id === saved.id).teamStatus, "blocked");
  await presence.touch(undefined);
  assert.equal((await dashboard.sessions()).find(({ id }) => id === saved.id).teamStatus, undefined);
});

test("Teams presence rejects expired, dead-process and unknown summaries", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-team-presence-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { randomUUID } = await import("node:crypto");
  const now = Date.now();
  await writeFile(join(dir, `${randomUUID()}.team.json`), JSON.stringify({ id: "expired", pid: process.pid, expiresAt: now - 1, status: "working" }));
  await writeFile(join(dir, `${randomUUID()}.team.json`), JSON.stringify({ id: "invalid", pid: process.pid, expiresAt: now + 60_000, status: "private" }));
  await writeFile(join(dir, `${randomUUID()}.team.json`), JSON.stringify({ id: "dead", pid: 2_147_000_000, expiresAt: now + 60_000, status: "blocked" }));
  assert.deepEqual([...await listTeamStatuses(dir)], []);
});

test("dashboard renders a separate Teams badge without changing Main status or Review changes", async (t) => {
  const html = await readFile(new URL("../web/dashboard.html", import.meta.url), "utf8");
  const script = await readFile(new URL("../web/dashboard.js", import.meta.url), "utf8");
  const dom = new JSDOM(html, { url: "http://127.0.0.1:3456/#team-status", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const sessions = [
    { ...saved, id: "working-team", name: "Ready Main", status: "ready", action: "focus", teamStatus: "working", canVerify: true, modified: +saved.modified },
    { ...saved, id: "blocked-team", name: "Blocked", status: "working", action: "focus", teamStatus: "blocked", modified: +saved.modified },
    { ...saved, id: "review-team", name: "Review the worktree workflow and annotation shortcut without widening the dashboard card", status: "saved", action: "resume", teamStatus: "review-ready", modified: +saved.modified },
    { ...saved, id: "unknown-team", name: "Unknown", status: "saved", action: "resume", teamStatus: "private", modified: +saved.modified },
    { ...saved, id: "no-team", name: "No team", status: "saved", action: "resume", modified: +saved.modified },
  ];
  dom.window.fetch = async () => ({ ok: true, json: async () => ({ sessions }) });
  dom.window.eval(`${tooltipScript}\n${script}`);
  await waitFor(() => dom.window.document.querySelectorAll(".card").length === sessions.length);
  const { document } = dom.window;
  const expected = new Map([["working-team", "Teams · Working"], ["blocked-team", "Teams · Blocked"], ["review-team", "Teams · Review ready"]]);
  for (const session of sessions) {
    const card = document.querySelector(`.card button.open[data-id="${session.id}"]`).closest(".card");
    const sidebarButton = document.querySelector(`.session-link[data-id="${session.id}"]`);
    const sidebarTitle = sidebarButton.querySelector(".session-title");
    const badgeText = expected.get(session.id);
    assert.equal(card.querySelectorAll(".team-status").length, badgeText ? 1 : 0);
    assert.equal(sidebarTitle.querySelectorAll(".team-status").length, badgeText ? 1 : 0);
    if (badgeText) {
      const sidebarBadge = sidebarTitle.querySelector(".team-status");
      const badge = card.querySelector(".team-status");
      assert.equal(badge.textContent, badgeText);
      assert.equal(badge.nextElementSibling, card.querySelector("h3"), "the Teams badge stays in the status row before the title");
      assert.equal(sidebarBadge.textContent, badgeText);
      assert.equal(sidebarButton.getAttribute("aria-describedby"), sidebarBadge.id, "the sidebar button describes its visible Teams badge");
      assert.equal(document.getElementById(sidebarButton.getAttribute("aria-describedby")), sidebarBadge);
    } else {
      assert.equal(sidebarButton.hasAttribute("aria-describedby"), false);
    }
    assert.ok(card.querySelector(`.pill .dot.${session.status}`), "Main indicator remains driven by Main status");
  }
  const review = document.querySelector('.card button.open[data-id="review-team"]').closest(".card");
  const reviewTitle = review.querySelector("h3");
  reviewTitle.dispatchEvent(new dom.window.MouseEvent("mouseenter"));
  assert.equal(document.querySelector('[role="tooltip"]').textContent, sessions[2].name, "clipped titles remain readable in full");
  const ready = document.querySelector('.card button.open[data-id="working-team"]').closest(".card");
  assert.equal(ready.querySelector(".pill .dot.ready") !== null, true);
  assert.equal(ready.querySelector(".team-status").textContent, "Teams · Working");
  const readySidebarButton = document.querySelector('.session-link[data-id="working-team"]');
  assert.equal(readySidebarButton.getAttribute("aria-label"), "Go to tab: Ready Main (Ready to chat)", "the existing accessible name remains unchanged");
  assert.equal(ready.querySelector(".verify-agent")?.textContent, "Review changes", "the review action keeps its existing card slot");
  assert.equal(document.querySelector('.stat[data-status-filter="ready"] b').textContent, "1", "Teams status does not affect Main counts");
});

test("dashboard pet stages follow session status without changing card actions", async (t) => {
  const html = await readFile(new URL("../web/dashboard.html", import.meta.url), "utf8");
  const script = await readFile(new URL("../web/dashboard.js", import.meta.url), "utf8");
  const dom = new JSDOM(html, { url: "http://127.0.0.1:3456/#dashboard-test", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { document, getComputedStyle } = dom.window;
  const style = document.createElement("style");
  style.textContent = await readFile(new URL("../web/dashboard.css", import.meta.url), "utf8");
  document.head.append(style);
  const cases = [
    ["working", "focus", false, "working"],
    ["ready", "focus", false, "ready"],
    ["error", "focus", false, "error"],
    ["disconnected", "reopen", false, "disconnected"],
    ["disconnected", "reopen", true, "terminal-working"],
    ["saved", "resume", false, "saved"],
    ["connected", "manual-tab", false, "connected"],
  ];
  const sessions = cases.map(([status, action, terminalWorking, name]) => ({
    ...saved, id: name, name, preview: "Session preview", status, action, terminalWorking, modified: +saved.modified,
    dashboardHost: name === "ready" || undefined,
  }));
  const requests = [];
  dom.window.fetch = async (path, options) => {
    if (path === "/api/open") requests.push(JSON.parse(options.body));
    else assert.match(path, /^\/api\/dashboard(?:\?refresh=1)?$/);
    return { ok: true, json: async () => ({ sessions }) };
  };
  dom.window.eval(script);
  await waitFor(() => document.querySelectorAll(".card .pet-stage").length === cases.length);

  const cardFor = (id) => document.querySelector(`.card button.open[data-id="${id}"]`).closest(".card");
  for (const [status, , , reaction] of cases) {
    const card = cardFor(reaction);
    const stage = card.querySelector(".pet-stage");
    assert.equal(stage.dataset.pet, reaction);
    assert.equal(stage.getAttribute("aria-hidden"), "true");
    assert.equal(stage.previousElementSibling.textContent, "Session preview");
    assert.equal(stage.closest(".card").querySelector(".row button.open").dataset.id, reaction);
    const indicator = card.querySelector(".pill");
    assert.ok(indicator.querySelector(`.dot.${status}`));
    assert.equal(indicator.textContent, "", "the status indicator has no visible label");
    const title = card.querySelector("h3");
    assert.equal(indicator.nextElementSibling, title, "the dot and title share the heading");
    assert.equal(getComputedStyle(title).whiteSpace, "nowrap");
    assert.equal(getComputedStyle(title).textOverflow, "ellipsis");
    assert.equal(card.querySelector(".dashboard-host-badge")?.textContent, reaction === "ready" ? "Dashboard host" : undefined);
  }
  assert.match(cardFor("ready").querySelector(".open").getAttribute("aria-label"), /\(Ready to chat\)$/);
  assert.match(document.querySelector(".stat[data-status-filter=disconnected]").textContent, /Disconnected/);
  assert.equal(document.querySelector(".stat[data-status-filter=disconnected] b").textContent, "2");
  assert.match(document.getElementById("legend").textContent, /Ready to chat/);

  sessions[3].terminalWorking = true;
  document.getElementById("refresh").click();
  await waitFor(() => cardFor("disconnected").querySelector(".pet-stage").dataset.pet === "terminal-working");
  const stageButton = document.getElementById("layout-pet-stage");
  const compactButton = document.getElementById("layout-compact");
  assert.equal(stageButton.getAttribute("aria-pressed"), "true");
  document.querySelector('.stat[data-status-filter="disconnected"]').click();
  assert.equal(document.querySelectorAll(".card").length, 2);
  compactButton.click();
  assert.equal(compactButton.getAttribute("aria-pressed"), "true");
  assert.equal(stageButton.getAttribute("aria-pressed"), "false");
  assert.equal(dom.window.document.body.dataset.layout, "compact");
  assert.equal(document.querySelectorAll(".card").length, 2, "switching layouts preserves the status filter");
  assert.equal(document.querySelectorAll(".card .pet-stage").length, 2);
  assert.equal(document.querySelector('.card [data-pet="terminal-working"]')?.classList.contains("pet-stage"), true);
  assert.equal(dom.window.localStorage.getItem("pi-dashboard-layout"), "compact");
  document.getElementById("refresh").click();
  await waitFor(() => document.body.dataset.layout === "compact" && cardFor("disconnected").querySelector(".pet-stage").dataset.pet === "terminal-working");
  assert.equal(document.querySelectorAll(".card").length, 2, "refresh preserves the active filter and compact layout");
  document.getElementById("clear-status-filter").click();
  assert.ok(cardFor("saved").querySelector(".pet-stage"), "Pet stage retains the saved archive box");
  assert.equal(cardFor("saved").querySelector(".pet-stage").dataset.pet, "saved");
  assert.equal(cardFor("saved").querySelector(".pet-stage").getAttribute("aria-hidden"), "true");
  assert.equal(cardFor("saved").querySelector(".pet-stage").parentElement.className, "card-content");
  compactButton.click();
  const savedStage = cardFor("saved").querySelector('.pet-stage[data-pet="saved"]');
  assert.notEqual(getComputedStyle(savedStage).display, "none", "compact saved cards show the box tile");
  assert.notEqual(getComputedStyle(savedStage.querySelector(".pet-archive")).display, "none");
  assert.equal(getComputedStyle(savedStage.querySelector(".pet-robot")).display, "none");
  assert.equal(getComputedStyle(savedStage.parentElement).gridTemplateColumns, getComputedStyle(cardFor("working").querySelector(".card-content")).gridTemplateColumns);
  assert.equal(cardFor("saved").querySelector(".open").textContent, "Resume chat");
  stageButton.click();
  assert.equal(document.querySelectorAll(".card").length, cases.length);
  const card = cardFor("disconnected");
  assert.equal(card.querySelector(".open").textContent, "Reopen chat");
  card.querySelector(".pet-stage").dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  assert.deepEqual(requests, [{ id: "disconnected", intent: "open" }]);
  await waitFor(() => cardFor("disconnected").querySelector(".open").getAttribute("aria-disabled") === "false");
});

test("dashboard restores its browser-local card layout preference", async (t) => {
  const html = await readFile(new URL("../web/dashboard.html", import.meta.url), "utf8");
  const script = await readFile(new URL("../web/dashboard.js", import.meta.url), "utf8");
  const dom = new JSDOM(html, { url: "http://127.0.0.1:3456/#layout-reload", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  dom.window.localStorage.setItem("pi-dashboard-layout", "compact");
  dom.window.fetch = async () => ({ ok: true, json: async () => ({ sessions: [{ ...saved, modified: +saved.modified, status: "saved", action: "resume" }] }) });
  dom.window.eval(script);
  await waitFor(() => dom.window.document.querySelector(".card"));
  assert.equal(dom.window.document.body.dataset.layout, "compact");
  assert.equal(dom.window.document.getElementById("layout-compact").getAttribute("aria-pressed"), "true");
  dom.window.document.getElementById("layout-pet-stage").click();
  assert.equal(dom.window.localStorage.getItem("pi-dashboard-layout"), "stage");
});

test("dashboard copies the selected project's exact directory path", async (t) => {
  const cwd = `/work/${"LongUnbrokenProjectDirectory".repeat(5)}`;
  const dashboard = await fixture(t, { list: async () => [{ ...saved, cwd }, { ...saved, id: "other" }] });
  const asset = async (path) => (await fetch(dashboard.url.origin + path)).text();
  const dom = new JSDOM(await asset("/"), { url: dashboard.url.href, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { document, navigator } = dom.window;
  const copied = [];
  const clipboard = { writeText: async (text) => copied.push(text) };
  Object.defineProperty(navigator, "clipboard", { value: clipboard });
  dom.window.fetch = (path) => dashboard.request(path);
  dom.window.eval(await asset("/dashboard.js"));

  await waitFor(() => document.querySelectorAll("button[data-project]").length === 2);
  const directory = document.getElementById("directory");
  const path = document.getElementById("project-path");
  const copy = document.getElementById("copy-project-path");
  const status = document.getElementById("project-path-status");
  assert.equal(directory.hidden, true, "only project views show the copy control");
  document.querySelector(`button[data-project="${cwd}"]`).click();
  assert.equal(directory.hidden, false);
  assert.equal(path.textContent, cwd, "long project paths stay fully present and selectable");
  assert.equal(document.getElementById("heading").textContent, cwd.split("/").at(-1));
  copy.focus();
  assert.equal(document.activeElement, copy);
  copy.click();
  await waitFor(() => status.textContent === "Path copied.");
  assert.deepEqual(copied, [cwd]);
  assert.equal(document.getElementById("notice").hidden, true, "copy feedback stays in the header");

  document.querySelector(`button[data-project="${saved.cwd}"]`).click();
  assert.equal(path.textContent, saved.cwd);
  assert.equal(status.textContent, "");
  clipboard.writeText = async () => { throw new Error("Clipboard unavailable"); };
  copy.click();
  await waitFor(() => status.textContent.includes("copy it manually"));
  document.querySelector('button[data-view="all"]').click();
  assert.equal(directory.hidden, true);
});

test("dashboard loads Codex quota without blocking sessions and shows the reset only in its tooltip", async (t) => {
  let reads = 0;
  const resetsAt = Math.floor(Date.now() / 1000) + 2 * 3600;
  const weeklyResetsAt = resetsAt + 2 * 24 * 3600;
  let now = resetsAt * 1000 - (3600 + 12 * 60 + 30) * 1000;
  let reportQuota;
  const result = new Promise((resolve) => { reportQuota = resolve; });
  const dashboard = await fixture(t, { readQuota: () => { reads++; return result; } });
  const state = async () => (await dashboard.request("/api/dashboard")).json();
  assert.equal((await fetch(dashboard.url.origin + "/api/dashboard")).status, 401);
  assert.equal(reads, 0);
  const initial = await state();
  assert.equal(initial.sessions[0].name, saved.name);
  assert.equal(initial.codexQuotaLeft, undefined);
  assert.equal(initial.codexWeeklyQuotaLeft, undefined);
  assert.equal((await state()).codexQuotaLeft, undefined);
  assert.equal(reads, 1, "dashboard polls share the in-flight read");
  reportQuota({ fiveHour: { left: 0, resetsAt }, weekly: { left: 61, resetsAt: weeklyResetsAt } });
  const quotaState = await waitFor(async () => {
    const data = await state();
    return data.codexQuotaLeft !== undefined && data;
  });
  assert.equal(quotaState.codexQuotaLeft, 0);
  assert.equal(quotaState.codexQuotaResetsAt, resetsAt);
  assert.equal(quotaState.codexWeeklyQuotaLeft, 61);
  assert.equal(quotaState.codexWeeklyQuotaResetsAt, weeklyResetsAt);

  const asset = async (path) => (await fetch(dashboard.url.origin + path)).text();
  const dom = new JSDOM(await asset("/"), { url: dashboard.url.href, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  dom.window.Date.now = () => now;
  dom.window.fetch = (path) => dashboard.request(path);
  dom.window.eval(await asset("/dashboard.js"));
  const { document } = dom.window;
  const [badge, weeklyBadge] = document.querySelectorAll("#legend .codex-quota");
  const tooltip = () => document.querySelector('[role="tooltip"]')?.textContent;
  await waitFor(() => !badge.hidden && !weeklyBadge.hidden);
  assert.equal(badge.textContent, "5-hour · 0% left");
  assert.equal(badge.previousElementSibling.textContent, "Saved");
  assert.equal(weeklyBadge.textContent, "Weekly · 61% left");
  assert.equal(weeklyBadge.previousElementSibling, badge);
  assert.equal(tooltip(), undefined);
  badge.focus();
  assert.equal(tooltip(), "Codex account usage limit\nResets in 1h 13m");
  weeklyBadge.focus();
  assert.equal(tooltip(), "Codex account usage limit\nResets in 2d 1h 13m");
  now = resetsAt * 1000;
  document.getElementById("refresh").click();
  await waitFor(() => badge.dataset.tooltip === "Codex account usage limit");
  assert.equal(badge.textContent, "5-hour · 0% left");
  assert.equal(weeklyBadge.dataset.tooltip, "Codex account usage limit\nResets in 2d");
  assert.equal(reads, 1, "subsequent polls use the cached quota");
});

for (const [window, label, index] of [["fiveHour", "5-hour", 0], ["weekly", "Weekly", 1]]) {
  test(`dashboard shows the ${label} quota independently`, async (t) => {
    const dashboard = await fixture(t, { readQuota: async () => ({ [window]: { left: 0 } }) });
    const asset = async (path) => (await fetch(dashboard.url.origin + path)).text();
    const dom = new JSDOM(await asset("/"), { url: dashboard.url.href, runScripts: "outside-only" });
    t.after(() => dom.window.close());
    // Start the non-blocking quota read before loading the dashboard script.
    await dashboard.request("/api/dashboard");
    dom.window.fetch = (path) => dashboard.request(path);
    dom.window.eval(await asset("/dashboard.js"));
    const badges = dom.window.document.querySelectorAll("#legend .codex-quota");
    await waitFor(() => !badges[index].hidden);
    assert.equal(badges[index].textContent, `${label} · 0% left`);
    assert.equal(badges[1 - index].hidden, true);
  });
}

test("dashboard can focus only its own hosting terminal through an authenticated same-origin request", async (t) => {
  let focused = 0;
  const dashboard = await fixture(t, { focusTerminal: async () => { focused++; } });
  const path = "/api/focus-terminal";
  const origin = dashboard.url.origin;
  const state = await (await dashboard.request("/api/dashboard")).json();
  assert.equal(state.canFocusTerminal, true);
  assert.equal((await fetch(origin + path, { method: "POST", body: "{}" })).status, 401);
  assert.equal((await fetch(origin + path, { method: "POST", headers: {
    Authorization: `Bearer ${dashboard.token}`, Origin: "null", "Content-Type": "application/json",
  }, body: "{}" })).status, 403);
  assert.equal((await dashboard.request(path, { id: saved.id })).status, 400);
  assert.equal(focused, 0);
  const response = await dashboard.request(path, {});
  assert.equal(response.status, 200);
  assert.match((await response.json()).message, /terminal hosting this dashboard/);
  assert.equal(focused, 1);
});

test("dashboard shows live Pi status without chat-tab polling and focuses the exact connected tab", async (t) => {
  let idle = true;
  let branch = [];
  let attempts = 0;
  let focused;
  const dashboard = await fixture(t, {
    canFocus: () => true,
    focus: async (tab) => { focused = tab; return ++attempts === 1; },
    resume: async () => assert.fail("a connected chat must not be launched"),
  });
  const chat = await startChatServer({ chat: {
    getBranch: () => branch, isIdle: () => idle,
    presence: createChatPresence(() => dashboard.presenceDir, () => ({ id: saved.id, cwd: saved.cwd, name: "Live name" })),
  } });
  t.after(chat.close);
  const tab = connect(chat.url);
  assert.equal((await dashboard.sessions())[0].status, "saved", "an unused chat link is not connected");
  assert.equal((await fetch(tab.url)).status, 200);
  assert.equal((await tab.request("/api/response")).status, 200);
  const connectionController = new AbortController();
  const connection = await fetch(`${tab.url.origin}/api/connection`, { headers: { Authorization: `Bearer ${tab.token}`, Origin: tab.url.origin }, signal: connectionController.signal });
  assert.equal(connection.status, 200);
  const connectionReader = keepStreamOpen(connection);
  await waitFor(async () => (await dashboard.sessions())[0]?.status === "ready");
  const [ready] = await dashboard.sessions();
  assert.equal(ready.status, "ready");
  assert.equal(ready.action, "focus");
  assert.equal(ready.name, "Live name");
  assert.doesNotMatch(JSON.stringify(ready), /private|127\.0\.0\.1|\?tab=/);
  assert.equal((await dashboard.action(saved.id, "focus")).status, 200);
  assert.equal(focused, tab.url.origin + "/" + tab.url.search);
  assert.ok(!focused.includes(tab.token));
  assert.match(await (await dashboard.action(saved.id, "focus")).text(), /no duplicate/);
  assert.equal((await dashboard.action(saved.id, "open")).status, 409, "stale reopen cannot act on a now-connected chat");
  idle = false;
  await waitFor(async () => (await dashboard.sessions())[0].status === "working");
  branch = [{ type: "message", message: { role: "assistant", stopReason: "error" } }];
  idle = true;
  let currentStatus;
  for (let attempt = 0; attempt < 240; attempt++) {
    currentStatus = (await dashboard.sessions())[0].status;
    if (currentStatus === "error") break;
    await delay(25);
  }
  assert.equal(currentStatus, "error");
  assert.equal((await tab.request("/api/close", {})).status, 200);
  connectionController.abort();
  const refreshedStatus = async () => (await (await dashboard.request("/api/dashboard?refresh=1")).json()).sessions[0].status;
  await waitFor(async () => await refreshedStatus() === "saved");
  assert.equal((await dashboard.action(saved.id, "focus")).status, 409, "stale focus must not resume a now-disconnected chat");
});

test("dashboard browser presence expires without polls even when Pi status changes", async (t) => {
  const realNow = Date.now;
  let elapsed = 0;
  t.mock.method(Date, "now", () => realNow() + elapsed);
  const dashboard = await fixture(t);
  let idle = true;
  const chat = await startChatServer({ chat: {
    getBranch: () => [], isIdle: () => idle,
    presence: createChatPresence(() => dashboard.presenceDir, () => saved),
  } });
  t.after(chat.close);
  const tab = connect(chat.url);
  const connectionController = new AbortController();
  const connection = await fetch(`${tab.url.origin}/api/connection`, { headers: { Authorization: `Bearer ${tab.token}`, Origin: tab.url.origin }, signal: connectionController.signal });
  assert.equal(connection.status, 200);
  const connectionReader = keepStreamOpen(connection);
  const status = async () => (await dashboard.sessions())[0].status;
  assert.equal((await tab.request("/api/response")).status, 200);
  assert.equal(await status(), "ready");
  elapsed = 120_000;
  idle = false;
  await waitFor(async () => await status() === "working");
  elapsed = 181_000;
  assert.equal(await status(), "saved", "Pi status updates cannot extend the browser lease");
  assert.equal(chat.hasActiveBrowserLink(), true, "the browser socket remains open despite expired fallback presence");
  assert.equal((await tab.request("/api/response")).status, 200, "the idle listener is still available to a returning tab");
  assert.equal(await status(), "working");
  elapsed = 301_000;
  assert.equal((await tab.request("/api/response")).status, 200);
  elapsed = 362_000;
  assert.equal(await status(), "working", "a browser poll renews its presence");
  connectionController.abort();
});

test("dashboard reconnects a disconnected Pi owner before considering a saved-session launch", { skip: process.platform === "win32" }, async (t) => {
  let attachments = 0;
  let launches = 0;
  const dashboard = await fixture(t, { resume: async (session) => { assert.deepEqual(session, saved); launches++; } });
  const owner = await registerSessionOwner(dashboard.ownerDir, { id: "unsaved", cwd: "/work/other" }, async () => {
    attachments++;
    return "attached";
  });
  t.after(owner.close);
  assert.deepEqual((await dashboard.sessions()).map(({ id, status }) => [id, status]), [["saved", "saved"], ["unsaved", "disconnected"]]);
  assert.equal((await dashboard.action("unsaved", "open")).status, 202);
  assert.equal(attachments, 1);
  assert.equal(launches, 0);
  assert.equal((await dashboard.action("unknown", "open")).status, 404);
  assert.equal((await dashboard.action("saved", "open")).status, 202);
  assert.equal((await dashboard.action("saved", "open")).status, 409);
  const resumed = await registerSessionOwner(dashboard.ownerDir, { id: saved.id, cwd: saved.cwd }, async () => { attachments++; return "attached"; });
  t.after(resumed.close);
  assert.equal((await dashboard.action(saved.id, "open")).status, 202, "closing the first browser tab during the launch cooldown must not block reattach");
  assert.equal(attachments, 2);
  assert.equal(launches, 1);
});

test("sidebar stops only the confirmed disconnected Pi owner and keeps the saved chat", { skip: process.platform === "win32" }, async (t) => {
  const dashboard = await fixture(t, { resume: async () => assert.fail("Stop must not launch a chat") });
  const startOwner = async () => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { registerSessionOwner } from ${JSON.stringify(new URL("../src/session-owner.ts", import.meta.url).href)};
      const hold = setInterval(() => {}, 60000);
      const owner = await registerSessionOwner(process.argv[1], { id: 'saved', cwd: '/work/project' }, async () => {
        throw new Error('Stop must not open a browser');
      }, () => {
        setImmediate(async () => { await owner.close(); clearInterval(hold); });
        return true;
      });
    `, dashboard.ownerDir], { env: { ...process.env, TMPDIR: join(dashboard.ownerDir, "..") } });
    const exited = once(child, "exit");
    t.after(async () => { child.kill(); await exited; });
    const target = await waitFor(async () => (await dashboard.sessions())[0]?.stopTarget);
    return { target, exited };
  };
  const path = "/api/session/stop";
  const { target, exited } = await startOwner();
  const stop = (requestTarget) => dashboard.request(path, { id: saved.id, target: requestTarget });
  assert.equal((await fetch(dashboard.url.origin + path, { method: "POST", body: "{}" })).status, 401);
  assert.equal((await fetch(dashboard.url.origin + path, { method: "POST", headers: {
    Authorization: `Bearer ${dashboard.token}`, Origin: "null", "Content-Type": "application/json",
  }, body: JSON.stringify({ id: saved.id, target }) })).status, 403);
  assert.equal((await dashboard.request(path, { id: saved.id, target, pid: process.pid })).status, 400);

  const host = await registerSessionOwner(dashboard.ownerDir, { id: "host", cwd: saved.cwd }, async () => "attached", () => assert.fail("Stop must not quit the dashboard host"));
  t.after(host.close);
  assert.equal((await dashboard.sessions()).find(({ id }) => id === "host").stopTarget, undefined);
  const duplicate = await registerSessionOwner(dashboard.ownerDir, saved, async () => "attached");
  t.after(duplicate.close);
  assert.equal((await dashboard.sessions()).find(({ id }) => id === saved.id).stopTarget, undefined);
  assert.equal((await stop(target)).status, 409);
  await duplicate.close();
  const presence = createChatPresence(() => dashboard.presenceDir, () => saved);
  t.after(presence.close);
  await presence.touch(Date.now() + 30_000);
  assert.equal((await dashboard.sessions()).find(({ id }) => id === saved.id).stopTarget, undefined);
  assert.equal((await stop(target)).status, 409);
  await presence.close();

  const asset = async (url) => (await fetch(dashboard.url.origin + url)).text();
  const dom = new JSDOM(await asset("/"), { url: dashboard.url.href, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const writes = [];
  dom.window.fetch = (url, options) => {
    const body = options.body && JSON.parse(options.body);
    if (body) writes.push([url, body]);
    return dashboard.request(url, body);
  };
  let confirmed = false;
  dom.window.confirm = (message) => { assert.match(message, /Saved work.*interrupted/); return confirmed; };
  dom.window.eval(await asset("/dashboard.js"));
  const { document } = dom.window;
  const icon = await waitFor(() => document.querySelector("#projects .stop-session"));
  assert.equal(document.querySelectorAll(".stop-session").length, 1);
  assert.equal(icon.getAttribute("aria-label"), `Stop Pi session: ${saved.name}`);
  icon.focus();
  icon.click();
  assert.deepEqual(writes, []);
  confirmed = true;
  icon.click();
  assert.deepEqual(await exited, [0, null]);
  await waitFor(() => !document.querySelector(".stop-session"));
  assert.equal(document.activeElement, document.querySelector('.session-link[data-id="saved"]'));
  assert.match(document.getElementById("message").textContent, /Saved chat history/);
  assert.deepEqual(writes, [[path, { id: saved.id, target }]]);
  assert.equal((await dashboard.sessions()).find(({ id }) => id === saved.id).status, "saved");

  const replacement = await startOwner();
  assert.notEqual(replacement.target, target);
  assert.equal((await stop(target)).status, 409, "a stale button must not stop a replacement owner");
  assert.equal((await dashboard.sessions()).find(({ id }) => id === saved.id).stopTarget, replacement.target);
});

test("Linux reconnect skips a suspended older owner without waking it or starting another Pi", { skip: process.platform !== "linux" }, async (t) => {
  let launches = 0, attaches = 0;
  const dashboard = await fixture(t, { resume: async () => { launches++; } });
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { registerSessionOwner } from ${JSON.stringify(new URL("../src/session-owner.ts", import.meta.url).href)};
    await registerSessionOwner(process.argv[1], { id: 'saved', cwd: '/work/project' }, async () => 'attached');
    process.kill(process.pid, 'SIGSTOP');
    setInterval(() => {}, 60000);
  `, dashboard.ownerDir], { env: { ...process.env, TMPDIR: join(dashboard.ownerDir, "..") } });
  const exited = once(child, "exit");
  t.after(async () => { child.kill("SIGKILL"); await exited; });
  const paused = async () => /^State:\s+T\b/m.test(await readFile(`/proc/${child.pid}/status`, "utf8"));
  await waitFor(paused);
  const running = await registerSessionOwner(dashboard.ownerDir, saved, async () => { attaches++; return "attached"; });
  try {
    const response = await dashboard.action(saved.id, "select");
    assert.equal(response.status, 202, await response.text());
    assert.equal(attaches, 1);
  } finally { await running.close(); }
  const onlyPaused = await dashboard.action(saved.id, "open");
  assert.equal(onlyPaused.status, 409);
  assert.match(await onlyPaused.text(), /suspended/);
  assert.equal(await paused(), true);
  child.kill("SIGCONT");
  await waitFor(async () => !await paused());
  assert.equal((await dashboard.action(saved.id, "open")).status, 202, "resuming the original job makes it eligible again");
  assert.equal(launches, 0);
});

test("a denied Kitty launch gives the original manual command without retrying", async (t) => {
  let attempts = 0;
  const dashboard = await fixture(t, { resume: async () => { attempts++; return false; } });
  const result = await (await dashboard.action(saved.id, "open")).json();
  assert.match(result.message, /launch permission/);
  assert.equal(result.command, "cd -- '/work/project' && pi --session '/private/transcripts/saved.jsonl'");
  assert.equal(attempts, 1);
});

test("Linux Edge card click resumes, reattaches, then focuses the exact existing tab", { skip: process.platform !== "linux" }, async (t) => {
  const agent = "Chrome/156.0 Edg/156.0";
  const manifest = JSON.parse(await readFile(new URL("../browser-extension/manifest.json", import.meta.url)));
  const extensionId = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex").slice(0, 32)
    .replace(/./g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
  let listener, focused, raised, peer, tab;
  let launches = 0, browserTabs = 0, connectionController;
  runInNewContext(await readFile(new URL("../browser-extension/switch-tab.js", import.meta.url), "utf8"), { chrome: {
    runtime: { onMessageExternal: { addListener: (fn) => { listener = fn; } } },
    tabs: { query: async ({ url }) => {
      assert.equal(url, "http://127.0.0.1/*");
      return [{ id: 9, windowId: 10, url: dashboard.url.href }, { id: 23, windowId: 6, url: tab }];
    }, update: async (id, options) => { assert.deepEqual(Object.keys(options), ["active"], "focus must never navigate/reload the tab"); assert.equal(options.active, true); focused = id; } },
    windows: { update: async (id, { focused }) => { assert.ok(focused); raised = id; } },
  } });
  const attach = async () => {
    const chat = await startChatServer({ chat: { getBranch: () => [], isIdle: () => true,
      presence: createChatPresence(() => dashboard.presenceDir, () => ({ id: saved.id, cwd: saved.cwd })),
    } });
    t.after(chat.close);
    peer = connect(chat.url);
    tab = peer.url.origin + peer.url.pathname + peer.url.search;
    assert.equal((await peer.request("/api/response")).status, 200);
    connectionController = new AbortController();
    const connection = await fetch(`${peer.url.origin}/api/connection`, { headers: peer.headers, signal: connectionController.signal });
    assert.equal(connection.status, 200);
    keepStreamOpen(connection);
    browserTabs++;
    return "attached";
  };
  const dashboard = await fixture(t, { resume: async () => {
    launches++;
    const owner = await registerSessionOwner(dashboard.ownerDir, saved, attach);
    t.after(owner.close);
    await attach();
  } });
  const dom = new JSDOM(await (await fetch(dashboard.url)).text(), { url: dashboard.url.href, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.fetch = (path, options) => fetch(dashboard.url.origin + path, { ...options, headers: { ...options.headers, Origin: dashboard.url.origin, "User-Agent": agent } });
  window.chrome = { runtime: { sendMessage: (id, message, respond) => {
    assert.equal(id, extensionId);
    assert.deepEqual(Object.keys(message), ["focusTab"]);
    assert.equal(message.focusTab, tab, "extension receives the selected locator without its token");
    assert.equal(listener(message, { frameId: 0, url: window.location.href }, respond), true);
  } } };
  window.eval(await (await fetch(dashboard.url.origin + "/dashboard.js")).text());
  const button = () => window.document.querySelector(".card .open");
  await waitFor(() => button()?.textContent === "Resume chat");
  button().click();
  await waitFor(() => button()?.textContent === "Go to tab");
  assert.deepEqual([launches, browserTabs], [1, 1]);
  assert.equal((await peer.request("/api/close", {})).status, 200);
  connectionController.abort();
  await waitFor(async () => (await dashboard.sessions())[0]?.status === "disconnected");
  // Click the stale connected card: the server must recheck and reuse the running Pi.
  window.document.querySelector(".card h3").click();
  await waitFor(() => browserTabs === 2 && button()?.textContent === "Go to tab");
  button().click();
  await waitFor(() => raised === 6);
  assert.equal(focused, 23);
  assert.deepEqual([launches, browserTabs], [1, 2], "connected focus does not create a Pi or another browser tab");
  assert.equal(listener({ focusTab: "https://example.invalid" }, { frameId: 0, url: window.location.href }, assert.fail), undefined);
  assert.equal(listener({ focusTab: tab }, { frameId: 1, url: window.location.href }, assert.fail), undefined);
  assert.equal(listener({ focusTab: tab }, { frameId: 0, url: "https://example.invalid" }, assert.fail), undefined);
});

test("dashboard protects session metadata and actions with a separate loopback capability", async (t) => {
  const dashboard = await fixture(t);
  const { url, token } = dashboard;
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(await page.text(), /Chat Dashboard/);
  assert.equal((await fetch(`${url.origin}/logo.png`)).headers.get("content-type"), "image/png");
  assert.equal((await fetch(`${url.origin}/api/dashboard`)).status, 401);
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const open = (origin, body) => fetch(`${url.origin}/api/open`, { method: "POST", headers: { ...headers, ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) });
  const request = { id: "saved", intent: "open" };
  assert.equal((await open(undefined, request)).status, 403);
  assert.equal((await open("https://example.test", request)).status, 403);
  assert.equal((await open(url.origin, { ...request, path: "/arbitrary" })).status, 400);
  const manual = await dashboard.action(saved.id, "open");
  assert.equal(manual.status, 200);
  assert.deepEqual(await manual.json(), { command: "cd -- '/work/project' && pi --session '/private/transcripts/saved.jsonl'" });
  assert.equal((await dashboard.request("/api/response")).status, 404, "dashboard token does not expose a transcript route");
});

test("dashboard clone cards show their parent without nesting or depending on the filter", async (t) => {
  const parent = { ...saved, name: "Original <em>work</em>" };
  const clone = { ...saved, id: "clone", path: "/private/transcripts/clone.jsonl", name: "Cloned chat", parentSessionPath: parent.path };
  const orphan = { ...saved, id: "orphan", path: "/private/transcripts/orphan.jsonl", name: "Orphaned clone", parentSessionPath: "/private/transcripts/missing.jsonl" };
  const dashboard = await fixture(t, { list: async () => [parent, clone, orphan] });
  const sessions = await dashboard.sessions();
  assert.equal(sessions.find(({ id }) => id === clone.id).parentId, parent.id);
  assert.ok(!JSON.stringify(sessions).includes("/private/transcripts/"));

  const asset = async (path) => (await fetch(dashboard.url.origin + path)).text();
  const dom = new JSDOM(await asset("/"), { url: dashboard.url.href, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  dom.window.fetch = (path) => dashboard.request(path);
  dom.window.eval(await asset("/dashboard.js"));
  const { document, Event } = dom.window;
  assert.match(dom.window.location.search, /^\?dashboard=[a-f0-9]{32}$/);
  assert.equal(dom.window.location.hash, "", "the locator stays visible but the token does not");
  const lineage = await waitFor(() => document.querySelector(".clone-lineage"));
  assert.equal(lineage.previousElementSibling.textContent, clone.name);
  assert.equal(lineage.textContent, `⑂ Cloned from ${parent.name}`);
  assert.equal(lineage.querySelector("em"), null);
  assert.equal(document.querySelectorAll(".grid > .card").length, 3);
  assert.equal(document.querySelectorAll(".clone-lineage").length, 1, "unknown parents have no label");

  const filter = document.getElementById("session-filter");
  filter.value = clone.name;
  filter.dispatchEvent(new Event("input"));
  assert.deepEqual([...document.querySelectorAll(".card h3")].map(({ textContent }) => textContent), [clone.name]);
  assert.equal(document.querySelector(".clone-lineage").textContent, lineage.textContent);
});

test("dashboard bookmarks survive restarts and renames and can be removed", async (t) => {
  const dashboard = await fixture(t);
  const path = "/api/session/bookmark";
  const mark = { id: saved.id, bookmarked: true };
  assert.equal((await dashboard.sessions())[0].bookmarked, false);
  const headers = { Origin: dashboard.url.origin, "Content-Type": "application/json" };
  const post = (extra) => fetch(dashboard.url.origin + path, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(mark) });
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ Authorization: `Bearer ${dashboard.token}`, Origin: "https://example.test" })).status, 403);
  assert.equal((await dashboard.request(path, { ...mark, bookmarked: "true" })).status, 400);
  assert.equal((await dashboard.request(path, { ...mark, id: "unknown" })).status, 404);
  assert.equal((await dashboard.request(path, mark)).status, 200);
  assert.equal((await dashboard.request(path, mark)).status, 200, "setting a bookmark twice does not toggle it off");
  dashboard.server.close();

  const reopened = await startDashboard({ ...dashboard.settings, list: async () => [{ ...saved, name: "Renamed work" }] });
  t.after(() => reopened.close());
  const client = connect(reopened.url);
  const sessions = async () => (await (await client.request("/api/dashboard")).json()).sessions;
  assert.deepEqual((await sessions()).map(({ name, bookmarked }) => [name, bookmarked]), [["Renamed work", true]]);
  assert.equal((await client.request(path, { ...mark, bookmarked: false })).status, 200);
  assert.equal((await sessions())[0].bookmarked, false);
});

test("dashboard bookmarks toggle without opening chats and filter the grouped view", async (t) => {
  const other = { ...saved, id: "slides", name: "Draft deck", cwd: "/work/slides" };
  const unmarked = { ...saved, id: "unmarked", name: "Unmarked work", cwd: other.cwd };
  const dashboard = await fixture(t, { list: async () => [saved, other, unmarked] });
  const asset = async (path) => (await fetch(dashboard.url.origin + path)).text();
  const dom = new JSDOM(await asset("/"), { url: dashboard.url.href, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const writes = [];
  dom.window.fetch = (path, options) => {
    assert.equal(options.headers.Authorization, `Bearer ${dashboard.token}`);
    const body = options.body ? JSON.parse(options.body) : undefined;
    if (body) writes.push([path, body]);
    return dashboard.request(path, body);
  };
  dom.window.eval(await asset("/dashboard.js"));
  const { document, Event, MouseEvent } = dom.window;
  const q = (selector) => document.querySelector(selector);
  const labels = (selector) => [...document.querySelectorAll(selector)].map((node) => node.textContent);
  const nav = q('[data-view="bookmarks"]');
  const button = (id) => q(`.bookmark[data-id="${id}"]`);
  const pressed = (id) => button(id)?.getAttribute("aria-pressed");
  const settled = (id, value) => pressed(id) === value && button(id).getAttribute("aria-disabled") === "false";
  const search = (query) => {
    q("#session-filter").value = query;
    q("#session-filter").dispatchEvent(new Event("input", { bubbles: true }));
  };
  await waitFor(() => button(saved.id));
  assert.equal(nav.hidden, false);
  nav.click();
  assert.match(q("#sessions").textContent, /No bookmarks yet/);
  q('[data-view="all"]').click();
  const all = labels(".card h3");
  assert.equal(pressed(saved.id), "false");
  button(saved.id).focus();
  button(saved.id).querySelector("path").dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await waitFor(() => settled(saved.id, "true"));
  assert.equal(document.activeElement, button(saved.id));
  button(other.id).click();
  await waitFor(() => settled(other.id, "true"));
  assert.deepEqual(labels(".card h3"), all);

  nav.click();
  assert.equal(q("#heading").textContent, "Bookmarks");
  assert.deepEqual(labels(".section h2"), ["project", "slides"]);
  assert.deepEqual(labels(".card h3"), [saved.name, other.name]);
  assert.deepEqual(labels("#projects .session-link .truncate"), [saved.name, other.name]);
  search("deck");
  assert.deepEqual(labels(".card h3"), [other.name]);
  search("/work/project");
  assert.deepEqual(labels(".card h3"), [saved.name]);
  search("");
  button(saved.id).focus();
  button(saved.id).click();
  await waitFor(() => !button(saved.id));
  assert.equal(document.activeElement, nav);
  assert.deepEqual(labels(".card h3"), [other.name]);
  assert.deepEqual(writes, [["/api/session/bookmark", { id: saved.id, bookmarked: true }],
    ["/api/session/bookmark", { id: other.id, bookmarked: true }], ["/api/session/bookmark", { id: saved.id, bookmarked: false }]]);
});

test("sidebar archives and restores a closed chat without opening it or overwriting a transcript", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-dashboard-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archiveDir = join(dir, "archive");
  const source = join(dir, "sessions");
  await mkdir(source);
  const session = { ...saved, path: join(source, "saved.jsonl"), modified: new Date() };
  const transcript = JSON.stringify({ type: "session", id: session.id });
  await writeFile(session.path, transcript);
  const dashboard = await fixture(t, { archiveDir, project: session.cwd, list: async () => await stat(session.path).then(() => [session], () => []) });
  const archive = (body) => dashboard.request("/api/session/archive", body);
  assert.equal((await archive({ id: session.id, path: session.path })).status, 400);
  assert.equal((await archive({ id: "missing" })).status, 404);
  const owner = await registerSessionOwner(dashboard.ownerDir, session, async () => assert.fail("Archive must not attach"));
  t.after(() => owner.close());
  assert.equal((await dashboard.sessions())[0].canArchive, undefined);
  assert.equal((await archive({ id: session.id })).status, 409);
  assert.equal(await readFile(session.path, "utf8"), transcript);
  await owner.close();

  const asset = async (path) => (await fetch(dashboard.url.origin + path)).text();
  const dom = new JSDOM(await asset("/"), { url: dashboard.url.href, runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const writes = [];
  dom.window.fetch = (path, options) => {
    const body = options.body && JSON.parse(options.body);
    if (body) writes.push([path, body]);
    return dashboard.request(path, body);
  };
  dom.window.eval(await asset("/dashboard.js"));
  const { document, MouseEvent } = dom.window;
  const button = await waitFor(() => document.querySelector("#projects .archive-session"));
  const archiveView = document.getElementById("archive-view");
  const archiveToggle = archiveView.querySelector("summary");
  const archiveList = document.getElementById("archived-sessions");
  assert.equal(archiveView.hidden, false);
  assert.equal(archiveView.open, false);
  archiveToggle.click();
  assert.equal(archiveView.open, true);
  assert.match(document.getElementById("archive-empty").textContent, /No archived chats/);
  assert.equal(button.getAttribute("aria-label"), `Archive: ${session.name}`);
  assert.equal(button.previousElementSibling.querySelector(".meta").textContent, "now");
  button.focus();
  button.querySelector("path").dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await waitFor(() => !document.querySelector("#projects .session-link"));
  assert.equal(document.activeElement, document.querySelector(".project-heading"));
  assert.match(document.getElementById("message").textContent, /Session archived/);
  assert.deepEqual(writes, [["/api/session/archive", { id: session.id }]]);
  assert.deepEqual(await dashboard.sessions(), []);
  await assert.rejects(stat(session.path), { code: "ENOENT" });
  const [entry] = await readdir(archiveDir);
  assert.equal(await readFile(join(archiveDir, entry, "saved.jsonl"), "utf8"), transcript);
  assert.equal(await readFile(join(archiveDir, entry, "original-path.txt"), "utf8"), session.path);
  assert.equal(archiveView.open, true);
  assert.equal(document.getElementById("archive-count").textContent, "1");
  assert.equal(archiveList.querySelector("li > span").textContent, session.name);
  assert.match(archiveList.querySelector("li .meta").textContent, /project · /);
  assert.equal(Date.parse(archiveList.querySelector("time").dateTime), Number(entry.slice(0, 13)));
  const restore = (body) => dashboard.request("/api/session/restore", body);
  assert.equal((await restore({ id: entry, path: session.path })).status, 400);
  assert.equal((await restore({ id: `../${entry}` })).status, 404);
  const restoreButton = archiveList.querySelector(".restore-session");
  assert.equal(restoreButton.getAttribute("aria-label"), `Restore: ${session.name}`);
  archiveToggle.click();
  assert.equal(archiveView.open, false);
  archiveToggle.click();
  await writeFile(session.path, "Do not overwrite this file");
  restoreButton.focus();
  restoreButton.click();
  await waitFor(() => /Nothing was overwritten/.test(document.getElementById("message").textContent));
  assert.equal(await readFile(session.path, "utf8"), "Do not overwrite this file");
  assert.equal(await readFile(join(archiveDir, entry, "saved.jsonl"), "utf8"), transcript);
  assert.equal(document.getElementById("archive-count").textContent, "1");
  await rm(source, { recursive: true });
  archiveList.querySelector(".restore-session").querySelector("path").dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await waitFor(() => document.getElementById("archive-count").textContent === "0");
  assert.equal(archiveView.open, true);
  assert.equal(document.activeElement, archiveToggle);
  assert.equal(archiveList.children.length, 0);
  assert.equal(await readFile(session.path, "utf8"), transcript);
  assert.deepEqual(await readdir(archiveDir), []);
  assert.equal((await dashboard.sessions())[0].name, session.name);
  assert.deepEqual(writes, [["/api/session/archive", { id: session.id }],
    ["/api/session/restore", { id: entry }], ["/api/session/restore", { id: entry }]]);
});

test("dashboard creates a fresh chat only in a listed project and stays available", async (t) => {
  const cwd = join(tmpdir(), "a project's source");
  const project = join(tmpdir(), "dashboard launch project");
  const listed = [{ ...saved, id: "other-project", cwd }];
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const calls = [];
  const dashboard = await fixture(t, {
    list: async () => listed,
    project,
    resume: async () => assert.fail("new chat must not resume a saved session"),
    createChat: async (project) => { calls.push(project); started.resolve(); await finish.promise; },
  });
  t.after(() => finish.resolve());
  const create = (body) => dashboard.request("/api/session/new", body);
  assert.equal((await fetch(`${dashboard.url.origin}/api/session/new`, { method: "POST" })).status, 401);
  assert.equal((await create({ cwd: "relative" })).status, 400);
  assert.equal((await create({ cwd, text: "launch this prompt" })).status, 400);
  assert.equal((await create({ cwd: join(tmpdir(), "unlisted") })).status, 404);
  assert.deepEqual(calls, []);
  const response = create({ cwd });
  await started.promise;
  assert.equal((await create({ cwd })).status, 409);
  finish.resolve();
  assert.equal((await response).status, 202);
  assert.deepEqual(calls, [cwd]);
  assert.deepEqual((await dashboard.sessions()).map(({ id }) => id), ["other-project"]);
  listed.length = 0;
  assert.equal((await create({ cwd })).status, 404, "recheck the project catalog before launching");
  const emptyDashboard = await dashboard.request("/api/dashboard");
  assert.deepEqual(await emptyDashboard.json(), { projects: [project], sessions: [], supportsBookmarks: true });
  assert.equal((await create({ cwd: project })).status, 202, "the launch directory is eligible even without prior chats");
  assert.deepEqual(calls, [cwd, project]);
});

test("dashboard forks only catalogued saved sessions into an existing directory without resuming them", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-dashboard-fork-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = { ...saved, path: join(root, "source.jsonl") };
  const cwd = join(root, "another project's workspace");
  await mkdir(cwd);
  await writeFile(source.path, "saved transcript");
  const starting = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const calls = [];
  const dashboard = await fixture(t, {
    list: async () => [source],
    archiveDir: join(root, "archive"),
    resume: async () => assert.fail("a fork must not resume the source"),
    forkChat: async (session) => { calls.push(session); starting.resolve(); await finish.promise; },
  });
  t.after(finish.resolve);
  const unsaved = await registerSessionOwner(dashboard.ownerDir, { id: "unsaved", cwd: source.cwd }, async () => assert.fail("a fork must not attach to an owner"));
  t.after(unsaved.close);
  const [listed, terminalOnly] = await dashboard.sessions();
  assert.equal(listed.canForkDirectory, true);
  assert.equal(listed.path, undefined);
  assert.equal(terminalOnly.id, "unsaved");
  assert.equal(terminalOnly.canForkDirectory, undefined);
  const endpoint = "/api/session/fork-directory";
  const post = (body) => dashboard.request(endpoint, body);
  const body = { id: source.id, cwd };
  assert.equal((await fetch(dashboard.url.origin + endpoint, { method: "POST" })).status, 401);
  assert.equal((await fetch(dashboard.url.origin + endpoint, { method: "POST", headers: {
    Authorization: `Bearer ${dashboard.token}`, Origin: "https://elsewhere.example", "Content-Type": "application/json",
  }, body: JSON.stringify(body) })).status, 403);
  assert.equal((await post({ ...body, id: "unsaved" })).status, 404);
  assert.equal((await post({ ...body, path: source.path })).status, 400, "the source file path is not a client input");
  for (const invalid of ["relative", `${cwd}\u0000`, source.path, join(root, "missing")]) {
    assert.equal((await post({ ...body, cwd: invalid })).status, 400);
  }
  assert.deepEqual(calls, []);
  const launched = post(body);
  await starting.promise;
  assert.equal((await post(body)).status, 409);
  assert.equal((await dashboard.request("/api/session/archive", { id: source.id })).status, 409, "do not archive the source while a fork is starting");
  finish.resolve();
  assert.equal((await launched).status, 202);
  assert.deepEqual(calls, [{ ...source, cwd }]);
  assert.equal(await readFile(source.path, "utf8"), "saved transcript");
});

test("verify starts an independent reviewer with only the selected worktree and display name", async (t) => {
  const calls = [];
  const dashboard = await fixture(t, { verifyChat: async (...args) => { calls.push(args); } });
  assert.equal((await dashboard.sessions())[0].canVerify, undefined, "unavailable worktrees do not advertise review controls");
  const post = body => dashboard.request('/api/session/verify', body);
  assert.equal((await post({ id: saved.id, prompt: 'history' })).status, 400);
  assert.equal((await post({ id: 'missing' })).status, 404);
  assert.equal((await post({ id: saved.id })).status, 202);
  assert.deepEqual(calls, [[saved.cwd, saved.name]]);
});

test("dashboard offers a manual start command when Terminal automation is unavailable", async (t) => {
  const dashboard = await fixture(t);
  const response = await dashboard.request("/api/session/new", { cwd: saved.cwd });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { command: process.platform === "win32"
    ? "Set-Location -LiteralPath '/work/project' -ErrorAction Stop; if ($?) { pi }"
    : "cd -- '/work/project' && pi" });
});

test("browser focus is scoped to an exact local tab locator and never asks the browser to navigate", () => {
  const tab = "http://127.0.0.1:12345/?tab=" + "a".repeat(32);
  const chrome = browserFocusArgs(tab, "Chrome/156.0 Safari/537.36");
  const safari = browserFocusArgs(tab, "Version/19 Safari/605.1.15");
  assert.equal(chrome.at(-1), tab);
  assert.match(chrome[1], /if URL of t is targetURL then\s+set active tab index of w to i/);
  assert.match(safari[1], /if URL of t is targetURL then\s+set current tab of w to t/);
  assert.equal(browserFocusArgs(tab, "Firefox/140.0"), undefined);
  assert.equal(browserFocusArgs(`${tab}#secret`, "Chrome/156.0"), undefined);
  assert.equal(browserFocusArgs(tab.replace("127.0.0.1", "example.test"), "Chrome/156.0"), undefined);
});

test("dashboard browser focus accepts only local dashboard locators", () => {
  const first = "http://127.0.0.1:12345/?dashboard=" + "a".repeat(32);
  const second = "http://127.0.0.1:12346/?dashboard=" + "b".repeat(32);
  const candidates = [first, `${first}#secret`, first.replace("dashboard", "tab"), first.replace("127.0.0.1", "example.test"), second];
  const chrome = dashboardFocusArgs(candidates, "Chrome/156.0 Safari/537.36");
  assert.deepEqual(chrome.slice(2), [first, second]);
  assert.match(chrome[1], /tabURL is locator or tabURL starts with \(locator & "#"\)/);
  assert.match(chrome[1], /set active tab index of w to i/);
  assert.match(dashboardFocusArgs(candidates, "Version/19 Safari/605.1.15")[1], /set current tab of w to t/);
  assert.equal(dashboardFocusArgs(candidates, "Firefox/140.0"), undefined);
});

test("dashboard filters projects and cards by name or directory within the selected view", async (t) => {
  const html = await readFile(new URL("../web/dashboard.html", import.meta.url), "utf8");
  const script = await readFile(new URL("../web/dashboard.js", import.meta.url), "utf8");
  const css = await readFile(new URL("../web/dashboard.css", import.meta.url), "utf8");
  const requests = [];
  const focus = Promise.withResolvers();
  const session = (id, name, cwd, status, action) => ({ id, name, cwd, status, action, modified: Date.now(), preview: "<img src=x>" });
  const entries = [session("a", "Hero copy", "/work/site", "working", "focus"), session("b", "Pricing review", "/work/site", "ready", "focus"),
    session("c", "Export failure", "/work/slides", "error", "focus"), session("d", "Draft deck", "/work/slides", "disconnected", "reopen")];
  const dom = new JSDOM(html, { url: "http://127.0.0.1:3456/#dashboard-test", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  dom.window.fetch = async (path, init) => {
    assert.equal(init.headers.Authorization, "Bearer dashboard-test");
    if (path.startsWith("/api/dashboard")) return { ok: true, json: async () => ({ sessions: entries, canFocusTerminal: true }) };
    requests.push([path, JSON.parse(init.body)]);
    if (path === "/api/focus-terminal") {
      assert.equal(init.referrerPolicy, "same-origin");
      return focus.promise;
    }
    return { ok: true, json: async () => JSON.parse(init.body).id === "d"
      ? { command: "pi --session /tmp/slides.jsonl" }
      : { message: "Opening a tab from the running Pi session." } };
  };
  dom.window.eval(`${tooltipScript}\n${script}`);
  const q = (selector) => dom.window.document.querySelector(selector);
  const style = dom.window.document.createElement("style");
  style.textContent = css;
  dom.window.document.head.append(style);
  const titles = () => [...dom.window.document.querySelectorAll(".card h3")].map((node) => node.textContent);
  const workingCount = () => q("#stats .dot.working").closest(".stat").querySelector("b").textContent;
  await waitFor(() => q(".card"));
  assert.equal(dom.window.location.hash, "");
  const scroll = q("#dashboard-scroll");
  assert.ok(scroll.contains(q(".card .dot.working")));
  for (const selector of ["#heading", "#summary", ".dashboard-tools", "#legend"]) {
    assert.equal(scroll.contains(q(selector)), false, `${selector} stays outside session scrolling`);
  }
  const projectScroll = q(".side-scroll");
  const views = q('.side nav[aria-label="Views"]');
  assert.ok(projectScroll.contains(q("#projects")));
  assert.equal(dom.window.getComputedStyle(projectScroll).overflow, "auto");
  assert.equal(projectScroll.contains(views), false, "views stay visible when projects scroll");
  assert.ok(views.compareDocumentPosition(projectScroll) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.ok(!q(".card img"), "saved message text stays inert");
  const tooltip = () => q('[role="tooltip"]');
  q("#refresh").focus();
  assert.equal(tooltip().className, "message-preview");
  assert.equal(tooltip().textContent, "Refresh chats");
  assert.equal(q("#refresh").getAttribute("aria-describedby"), tooltip().id);
  q('[data-project="/work/site"]').dispatchEvent(new dom.window.MouseEvent("mouseenter"));
  assert.equal(tooltip().textContent, "/work/site");
  q('.card [data-id="a"]').dispatchEvent(new dom.window.MouseEvent("mouseenter"));
  assert.equal(tooltip().textContent, "Hero copy");
  const ringColor = (selector) => dom.window.getComputedStyle(q(selector)).borderTopColor;
  for (const selector of ["#stats .dot.disconnected", "#legend .dot.disconnected"]) {
    q(selector).closest(".pill").dispatchEvent(new dom.window.MouseEvent("mouseenter"));
    assert.equal(tooltip().textContent, "No chat tab connected");
    assert.equal(ringColor(selector), "rgb(117, 117, 110)");
  }
  q(".card .dot.disconnected").closest(".pill").dispatchEvent(new dom.window.MouseEvent("mouseenter"));
  assert.equal(tooltip().textContent, "Running in Terminal · No chat tab connected");
  assert.equal(ringColor(".card .dot.disconnected"), "rgb(60, 154, 106)");
  const disconnectedCount = () => q("#stats .dot.disconnected").closest(".stat").querySelector("b").textContent;
  assert.equal(disconnectedCount(), "1");
  for (const selector of ['#projects [data-id="d"]', '.card [data-id="d"]']) {
    q(selector).dispatchEvent(new dom.window.MouseEvent("mouseenter"));
    assert.equal(tooltip().textContent, "Draft deck · Running in Terminal · No chat tab connected");
  }
  const time = q(".card time");
  time.dispatchEvent(new dom.window.MouseEvent("mouseenter"));
  assert.equal(tooltip().textContent, new Date(time.dateTime).toLocaleString());
  time.dispatchEvent(new dom.window.MouseEvent("mouseleave"));
  assert.equal(tooltip(), null);
  assert.equal(dom.window.document.querySelectorAll("[title]").length, 0);
  q("#refresh").blur();
  entries[3].terminalWorking = true;
  q("#refresh").click();
  await waitFor(() => q("#projects .dot.disconnected.terminal-working"));
  q(".card .dot.disconnected.terminal-working").closest(".pill").dispatchEvent(new dom.window.MouseEvent("mouseenter"));
  assert.equal(tooltip().textContent, "Working in Terminal · No chat tab connected");
  assert.equal(ringColor(".card .dot.disconnected.terminal-working"), "rgb(217, 119, 87)");
  assert.equal(ringColor("#stats .dot.disconnected"), "rgb(117, 117, 110)");
  q('#projects [data-id="d"]').focus();
  assert.equal(tooltip().textContent, "Draft deck · Working in Terminal · No chat tab connected");
  assert.equal(disconnectedCount(), "1");
  assert.equal(workingCount(), "1", "a disconnected working session isn't counted as connected working");
  delete entries[3].terminalWorking;
  q("#refresh").click();
  await waitFor(() => !q(".dot.disconnected.terminal-working"));
  const filter = (value) => {
    const field = q("#session-filter");
    field.value = value;
    field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  };
  filter("  pRICing ");
  assert.deepEqual(titles(), ["Pricing review"]);
  assert.equal(dom.window.document.querySelectorAll("#projects .session-link").length, 1);
  filter("/WORK/SLIDES");
  assert.deepEqual(titles(), ["Export failure", "Draft deck"]);
  assert.equal(q('#projects [data-project="/work/site"]'), null);
  const refresh = q("#refresh");
  assert.equal(refresh.getAttribute("aria-label"), "Refresh chats");
  assert.ok(refresh.querySelector('svg[aria-hidden="true"] path'));
  refresh.click();
  await waitFor(() => q("#message").textContent === "Dashboard refreshed.");
  assert.deepEqual(titles(), ["Export failure", "Draft deck"], "refresh preserves the filter");
  scroll.scrollTop = 100;
  q('[data-view="attention"]').click();
  assert.equal(scroll.scrollTop, 0, "switching views resets the session scroller");
  assert.deepEqual(titles(), ["Export failure"]);
  assert.equal(workingCount(), "0", "the status overview still respects the directory filter");
  filter("");
  assert.deepEqual(titles(), ["Pricing review", "Export failure"]);
  assert.equal(workingCount(), "1", "Needs attention hides working cards but still counts them");
  assert.equal(q("#summary").textContent, "2 of 4 sessions need attention");
  entries[0].status = "ready";
  q("#refresh").click();
  await waitFor(() => workingCount() === "0");
  assert.ok(titles().includes("Hero copy"));
  entries[0].status = "working";
  q("#refresh").click();
  await waitFor(() => workingCount() === "1");
  assert.deepEqual(titles(), ["Pricing review", "Export failure"]);
  const openPricing = () => q('.card button[data-id="b"]');
  openPricing().click();
  await waitFor(() => openPricing().getAttribute("aria-disabled") === "false");
  assert.equal(q("#notice").hidden, true, "successful opens do not show a notice");
  q('[data-project="/work/slides"]').click();
  filter("pricing");
  assert.deepEqual(titles(), []);
  assert.match(q("#sessions").textContent, /No sessions match/);
  assert.equal(q("#heading").textContent, "slides", "a filter does not reset the selected project");
  filter("");
  assert.deepEqual(titles(), ["Export failure", "Draft deck"]);
  q('.card button[data-id="d"]').click();
  await waitFor(() => !q("#notice").hidden);
  assert.equal(q("#manual").hidden, false, "manual instructions still need a visible notice");
  assert.equal(q("#command").value, "pi --session /tmp/slides.jsonl");
  assert.deepEqual(requests, [["/api/open", { id: "b", intent: "focus" }], ["/api/open", { id: "d", intent: "open" }]]);
  const terminal = q("#focus-terminal");
  assert.equal(terminal.hidden, false);
  assert.equal(terminal.dataset.tooltip, "Switch to Terminal");
  assert.ok(terminal.querySelector('svg[aria-hidden="true"]'));
  terminal.click();
  assert.equal(terminal.disabled, true);
  terminal.click();
  assert.deepEqual(requests.slice(2), [["/api/focus-terminal", {}]], "a project selection cannot redirect terminal focus");
  focus.resolve({ ok: false, json: async () => ({ error: "Check macOS Automation permissions." }) });
  await waitFor(() => !terminal.disabled);
  assert.equal(q("#message").textContent, "Check macOS Automation permissions.");
});

test("dashboard project order stays fixed when chat activity changes", async (t) => {
  const html = await readFile(new URL("../web/dashboard.html", import.meta.url), "utf8");
  const script = await readFile(new URL("../web/dashboard.js", import.meta.url), "utf8");
  const dom = new JSDOM(html, { url: "http://127.0.0.1:3456/#dashboard-test", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const alpha = "/work/repos/alpha";
  const zeta = "/work/other/zeta";
  const sessions = [
    { id: "z", name: "Zeta chat", cwd: zeta, status: "ready", action: "focus" },
    { id: "a", name: "Draft", cwd: alpha, status: "disconnected", action: "reopen", modified: 2 },
    { id: "b", name: "Review", cwd: alpha, status: "disconnected", action: "reopen", modified: 1 },
  ];
  dom.window.fetch = async () => ({ ok: true, json: async () => ({ sessions }) });
  dom.window.eval(`${tooltipScript}\n${script}`);
  const { document } = dom.window;
  const labels = (selector) => [...document.querySelectorAll(selector)].map((node) => node.textContent);
  const titles = () => labels("#sessions .card h3");
  const assertProjectOrder = () => {
    assert.deepEqual(labels("#projects .project-heading .truncate"), ["alpha", "zeta"]);
    assert.deepEqual(labels("#sessions .section h2"), ["alpha", "zeta"]);
  };
  await waitFor(() => titles().length === 3);
  assertProjectOrder();
  assert.deepEqual(titles(), ["Draft", "Review", "Zeta chat"]);

  sessions[0].status = "disconnected";
  sessions[2].status = "ready";
  document.querySelector("#refresh").click();
  await waitFor(() => titles()[0] === "Review");
  assertProjectOrder();
  assert.deepEqual(titles(), ["Review", "Draft", "Zeta chat"]);
});

test("dashboard status cards filter the current session list without narrowing the counts or sidebar", async (t) => {
  const html = await readFile(new URL("../web/dashboard.html", import.meta.url), "utf8");
  const script = await readFile(new URL("../web/dashboard.js", import.meta.url), "utf8");
  const dom = new JSDOM(html, { url: "http://127.0.0.1:3456/#dashboard-test", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const sessions = [
    { id: "a", name: "Draft", cwd: "/work/site", status: "disconnected", action: "reopen" },
    { id: "b", name: "Review", cwd: "/work/site", status: "ready", action: "focus" },
    { id: "c", name: "Export", cwd: "/work/slides", status: "disconnected", action: "reopen" },
  ];
  dom.window.fetch = async () => ({ ok: true, json: async () => ({ sessions }) });
  dom.window.eval(`${tooltipScript}\n${script}`);
  const q = (selector) => dom.window.document.querySelector(selector);
  const all = (selector) => [...dom.window.document.querySelectorAll(selector)];
  const stat = (state) => q(`[data-status-filter="${state}"]`);
  const titles = () => all(".card h3").map((node) => node.textContent);
  const counts = () => all(".stat b").map((node) => node.textContent);
  const clear = q("#clear-status-filter");
  const search = (value) => {
    const field = q("#session-filter");
    field.value = value;
    field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  };
  await waitFor(() => stat("disconnected"));
  assert.equal(clear.hidden, true);
  stat("disconnected").focus();
  stat("disconnected").click();
  assert.deepEqual(titles(), ["Draft", "Export"]);
  assert.deepEqual(counts(), ["0", "1", "2", "0"]);
  assert.equal(all("#projects .session-link").length, 3);
  assert.equal(stat("disconnected").getAttribute("aria-pressed"), "true");
  assert.equal(dom.window.document.activeElement, stat("disconnected"));
  for (const [layout, control] of [["compact", "compact"], ["stage", "pet-stage"]]) {
    q(`#layout-${control}`).click();
    assert.equal(dom.window.document.body.dataset.layout, layout);
    assert.deepEqual(titles(), ["Draft", "Export"]);
    assert.deepEqual(counts(), ["0", "1", "2", "0"]);
    assert.equal(dom.window.document.activeElement, stat("disconnected"));
  }

  sessions[2].status = "ready";
  q("#refresh").click();
  await waitFor(() => counts()[2] === "1");
  assert.deepEqual(titles(), ["Draft"], "refresh keeps the filter and uses the latest status");
  assert.equal(dom.window.document.activeElement, stat("disconnected"));
  search("review");
  assert.deepEqual(titles(), []);
  assert.match(q("#sessions").textContent, /No sessions match the status filter/);
  assert.deepEqual(counts(), ["0", "1", "0", "0"]);
  stat("ready").click();
  assert.deepEqual(titles(), ["Review"]);
  assert.equal(all('#stats [aria-pressed="true"]').length, 1);
  assert.equal(stat("disconnected").getAttribute("aria-pressed"), "false");
  assert.equal(clear.hidden, false);
  clear.focus();
  clear.click();
  assert.equal(clear.hidden, true);
  assert.equal(stat("ready").getAttribute("aria-pressed"), "false");
  assert.equal(dom.window.document.activeElement, stat("ready"));
  assert.equal(q("#session-filter").value, "review");

  search("");
  q('[data-project="/work/site"]').click();
  stat("ready").click();
  assert.deepEqual(titles(), ["Review"]);
  assert.deepEqual(counts(), ["0", "1", "1", "0"]);
  stat("ready").click();
  assert.deepEqual(titles(), ["Review", "Draft"]);
  stat("disconnected").click();
  q('[data-view="attention"]').click();
  assert.deepEqual(titles(), ["Review", "Export"]);
  assert.equal(all("#stats button").length, 0);
  assert.equal(clear.hidden, true);
  q('[data-view="bookmarks"]').click();
  assert.equal(all("#stats button").length, 0);
  assert.match(q("#sessions").textContent, /No bookmarks yet/);
  q('[data-view="all"]').click();
  assert.equal(titles().length, 3, "changing views clears the status filter");
});

test("Create new chat completes known projects by name or path and submits only the confirmed choice", async (t) => {
  const html = await readFile(new URL("../web/dashboard.html", import.meta.url), "utf8");
  const script = await readFile(new URL("../web/dashboard.js", import.meta.url), "utf8");
  const dom = new JSDOM(html, { url: "http://127.0.0.1:3456/#dashboard-test", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  let projects = ["/work/one", "/work/two", "/work/empty"];
  const sessions = ["/work/one", "/work/two", "/work/two", ""].map((cwd, id) => ({
    id: String(id), cwd, name: `Chat ${id}`, status: "saved", action: "resume", modified: null,
  }));
  const created = Promise.withResolvers();
  const requests = [];
  dom.window.fetch = async (path, init) => {
    if (path.startsWith("/api/dashboard")) return { ok: true, json: async () => ({ projects, sessions }) };
    assert.equal(path, "/api/session/new");
    requests.push(JSON.parse(init.body));
    return created.promise;
  };
  new Script(`${tooltipScript}\n${script}`, {
    filename: fileURLToPath(new URL("../web/dashboard.js", import.meta.url)),
    importModuleDynamically: vmConstants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  }).runInContext(dom.getInternalVMContext());
  const q = (selector) => dom.window.document.querySelector(selector);
  const button = q("#create-chat");
  await waitFor(() => !button.disabled);
  assert.equal(button.closest(".dashboard-tools")?.className, "dashboard-tools");
  assert.equal(button.getAttribute("aria-label"), "Create new chat");
  assert.equal(button.querySelector('[aria-hidden="true"]').textContent, "📝");
  const filter = q("#session-filter");
  filter.value = "one";
  filter.dispatchEvent(new dom.window.Event("input"));
  const dialog = q("#new-chat-dialog");
  const field = q("#new-chat-project");
  button.click();
  button.click();
  await waitFor(() => dialog.open);
  assert.equal(field.value, "", "a project must be chosen from All sessions");
  assert.equal(dom.window.document.activeElement, field);
  assert.equal(field.getAttribute("aria-expanded"), "true");
  const options = () => [...q("#new-chat-projects").children];
  assert.deepEqual(options().map(({ dataset }) => dataset.cwd), ["/work/empty", "/work/one", "/work/two"]);
  assert.equal(options()[0].querySelector("strong").textContent, "empty");
  const type = (value) => {
    field.value = value;
    field.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  };
  const key = (key) => field.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  const submit = () => q("#new-chat-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
  type("  EMP ");
  assert.deepEqual(options().map(({ dataset }) => dataset.cwd), ["/work/empty"]);
  options()[0].querySelector("strong").click();
  assert.equal(field.value, "/work/empty", "mouse selection fills the known directory");
  assert.equal(q("#submit-new-chat").disabled, false);
  assert.equal(field.getAttribute("aria-expanded"), "false");
  projects = ["/work/one", "/work/two"];
  q("#refresh").click();
  await waitFor(() => q("#message").textContent === "Dashboard refreshed.");
  submit();
  assert.match(q("#new-chat-error").textContent, /no longer available/);
  assert.equal(dom.window.document.activeElement, field);
  assert.deepEqual(requests, [], "a confirmed project removed by a refresh is not submitted");
  q("#cancel-new-chat").click();
  assert.equal(dialog.open, false);
  assert.deepEqual(requests, []);
  q('[data-project="/work/one"]').click();
  button.click();
  await waitFor(() => dialog.open);
  assert.equal(field.value, "/work/one", "the project view preselects its project");
  type("/work/two");
  submit();
  assert.deepEqual(requests, [], "typing an exact path does not confirm it");
  type("/work/unknown");
  assert.equal(q("#new-chat-no-projects").hidden, false);
  assert.equal(q("#submit-new-chat").disabled, true);
  submit();
  assert.deepEqual(requests, [], "edited or unlisted paths are not submitted");
  type("/WORK/TW");
  assert.deepEqual(options().map(({ dataset }) => dataset.cwd), ["/work/two"]);
  assert.equal(key("ArrowDown"), false);
  assert.equal(field.getAttribute("aria-activedescendant"), options()[0].id);
  assert.equal(options()[0].getAttribute("aria-selected"), "true");
  assert.equal(key("Escape"), false);
  assert.equal(dialog.open, true, "Escape closes suggestions before the dialog");
  assert.equal(field.getAttribute("aria-expanded"), "false");
  assert.equal(field.hasAttribute("aria-activedescendant"), false);
  key("ArrowUp");
  assert.equal(key("Enter"), false);
  assert.equal(field.value, "/work/two");
  assert.deepEqual(requests, [], "accepting a completion does not start a chat");
  submit();
  submit();
  assert.deepEqual(requests, [{ cwd: "/work/two" }]);
  assert.equal(q("#submit-new-chat").disabled, true);
  created.resolve({ ok: true, json: async () => ({ message: "Opening new chat" }) });
  await waitFor(() => !dialog.open);
  assert.equal(q("#message").textContent, "Opening new chat");
  assert.equal(q("#heading").textContent, "one", "creating a chat does not leave the current dashboard view");
});

test("Review changes opens Quick first and submitting starts the reviewer, not the card action", async (t) => {
  const html = await readFile(new URL('../web/dashboard.html', import.meta.url), 'utf8');
  const script = await readFile(new URL('../web/dashboard.js', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:3456/#dashboard-test', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  const posts = [];
  dom.window.fetch = async (path, init) => {
    if (path === '/api/dashboard') return { ok: true, json: async () => ({ projects: [saved.cwd], sessions: [{ ...saved, modified: +saved.modified, status: 'saved', action: 'resume', canVerify: true }] }) };
    posts.push([path, JSON.parse(init.body)]);
    return { ok: true, json: async () => ({ message: 'Starting reviewer' }) };
  };
  dom.window.eval(`${tooltipScript}\n${script}`);
  (await waitFor(() => dom.window.document.querySelector('.card .verify-agent'))).click();
  assert.equal(dom.window.document.querySelector('#review-dialog').open, true);
  assert.equal(dom.window.document.querySelector('[data-review-mode="quick"]').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(posts, [], 'opening the review dialog does not start a request');
  dom.window.document.querySelector('#review-submit').click();
  await waitFor(() => dom.window.document.querySelector('#review-status').textContent === 'Starting reviewer');
  assert.deepEqual(posts, [['/api/session/verify', { id: saved.id }]]);
});

test("the dashboard sidebar timestamp action opens a fork picker, not the source chat", async (t) => {
  const source = { ...saved, modified: +saved.modified, status: "saved", action: "resume", canForkDirectory: true, canArchive: true };
  const unsaved = { ...source, id: "unsaved", name: "Without a transcript", modified: null, canForkDirectory: undefined };
  const projects = [saved.cwd, "/work/known-destination"];
  const html = await readFile(new URL("../web/dashboard.html", import.meta.url), "utf8");
  const script = await readFile(new URL("../web/dashboard.js", import.meta.url), "utf8");
  const dom = new JSDOM(html, { url: "http://127.0.0.1:3456/#dashboard-test", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  const posts = [];
  dom.window.fetch = async (path, init) => {
    if (path === "/api/dashboard") return { ok: true, json: async () => ({ projects, sessions: [source, unsaved] }) };
    assert.equal(path, "/api/session/fork-directory");
    posts.push(JSON.parse(init.body));
    return posts.length === 1 ? { ok: false, json: async () => ({ error: "That destination directory is unavailable." }) }
      : { ok: true, json: async () => ({ message: "Starting the fork" }) };
  };
  new Script(`${tooltipScript}\n${script}`, {
    filename: fileURLToPath(new URL("../web/dashboard.js", import.meta.url)),
    importModuleDynamically: vmConstants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  }).runInContext(dom.getInternalVMContext());
  const { document } = dom.window;
  const q = (selector) => document.querySelector(selector);
  const action = await waitFor(() => q(`.sidebar-session .session-age button[data-id="${source.id}"]`));
  assert.equal(action.closest(".session-age").querySelector(".meta").textContent, "now");
  assert.ok(action.closest(".sidebar-session").querySelector(".archive-session"), "forking must not replace the Archive action");
  assert.equal(q('.session-age button[data-id="unsaved"]'), null);
  assert.equal(q('.card .fork-directory'), null);
  action.focus();
  assert.equal(q(".message-preview").textContent, "Fork chat into another directory");
  action.click();
  const dialog = q("#new-chat-dialog");
  const field = q("#new-chat-project");
  await waitFor(() => dialog.open);
  assert.equal(document.activeElement, field);
  assert.match(q("#directory-fork-description").textContent, /Saved work.*stays/);
  assert.deepEqual(posts, [], "clicking the icon does not open or fork immediately");
  q('[role="option"][data-cwd="/work/known-destination"]').click();
  assert.equal(field.value, "/work/known-destination");
  const submit = () => q("#new-chat-form").dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
  submit();
  await waitFor(() => q("#new-chat-error").textContent);
  assert.equal(dialog.open, true);
  assert.equal(q("#new-chat-error").textContent, "That destination directory is unavailable.");
  assert.equal(document.activeElement, field);
  assert.equal(field.value, "/work/known-destination");
  field.value = "/work/known";
  field.dispatchEvent(new dom.window.Event("input"));
  assert.equal(q("#new-chat-projects").childElementCount, 1);
  const enter = new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  assert.equal(field.dispatchEvent(enter), true, "Enter submits the pasted path instead of silently selecting a fuzzy match");
  assert.equal(field.value, "/work/known");
  assert.equal(q("#submit-new-chat").disabled, false);
  submit();
  submit();
  await waitFor(() => !dialog.open);
  assert.deepEqual(posts, [{ id: source.id, cwd: "/work/known-destination" }, { id: source.id, cwd: field.value }]);
  assert.equal(q("#message").textContent, "Starting the fork");
  q("#create-chat").click();
  await waitFor(() => dialog.open);
  assert.equal(q("#new-chat-heading").textContent, "Create new chat", "the shared picker returns to create mode");
});
