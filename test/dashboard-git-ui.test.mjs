import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate as flush } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { mountDashboardGit } from "../web/dashboard-git.js";

const html = await readFile(new URL("../web/dashboard.html", import.meta.url), "utf8");
const project = "/work/main-checkout";
const plain = "/work/plain-project";
const linked = "/work/linked-chat";
const localName = "feature/TICKET-42-ui";
const remoteName = `origin/${localName}`;
const repo = {
  state: "ready", snapshot: "snapshot", defaultBranch: "main", defaultView: "main-view",
  checkout: { path: project, branch: "main" },
  branches: [
    { name: "main", key: "main", kind: "local" },
    { name: localName, key: "local", kind: "local" },
    { name: remoteName, key: "remote", kind: "remote" },
  ],
};
const page = (view, subject, next) => ({
  view, next, hasMore: !!next, commits: [{ id: subject, parents: [], shortHash: "abc", subject, author: "Fixture" }],
});

function fixture(t, chatScope) {
  const { window } = new JSDOM(html);
  t.after(() => window.close());
  const { document } = window;
  const $ = id => document.getElementById(id);
  const dialog = $("git-graph-dialog");
  // Model initial native focus and open state; tests can deliver a queued close event separately.
  dialog.showModal = () => { dialog.open = true; $("git-close").focus(); };
  dialog.close = () => { dialog.open = false; };
  const pending = [];
  const git = mountDashboardGit(window, { chatScope, api(path, body) {
    const request = Promise.withResolvers();
    pending.push({ path, body, ...request });
    return request.promise;
  } });
  const take = (action, payload = {}, cwd = project) => {
    const request = pending.shift();
    assert.ok(request, `expected a ${action} request`);
    assert.equal(request.path, "/api/dashboard/git");
    assert.deepEqual(request.body, { action, cwd, ...(chatScope ? { chatScope } : {}), ...payload });
    return request;
  };
  const search = $("git-branch-search"), trigger = $("git-branch-trigger");
  const enterText = value => { search.value = value; search.dispatchEvent(new window.Event("input", { bubbles: true })); };
  const press = (key, options = {}) => search.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
  const choices = () => [...$("git-branch-results").querySelectorAll("button")];
  const choose = name => {
    trigger.click();
    $(name === remoteName ? "git-branch-remote" : "git-branch-local").click();
    enterText(name);
    const button = choices().find(item => item.getAttribute("aria-label") === name);
    assert.ok(button, `expected result ${name}`);
    button.click();
  };
  const subjects = () => [...$("git-history").querySelectorAll(".git-subject")].map(node => node.textContent);
  const open = async (data = repo) => {
    const opened = git.open(project);
    take("repo").resolve(data);
    await opened;
  };
  const visible = selector => {
    const node = dialog.querySelector(selector);
    assert.ok(node, `expected ${selector}`);
    return !node.closest("[hidden], dialog:not([open])");
  };
  // Model a Safari pointer click, which does not first focus the button.
  const showWorktrees = () => $("git-view-worktrees").click();
  return { window, document, $, dialog, git, pending, take, search, trigger, enterText, press, choices, choose, subjects, open, visible, showWorktrees };
}

const worktreeBrowser = ['label[for="git-worktree-search"]', "#git-worktree-search", "#git-worktrees-list", "#git-worktrees-empty", "#git-worktree-detail"];
const gitControls = ["#git-view-graph", "#git-view-worktrees", "#git-branch-trigger", "#git-branch-search", "#git-history", "#git-detail", "#git-more", ...worktreeBrowser];
function assertHidden(visible, selectors) {
  for (const selector of selectors) assert.equal(visible(selector), false, `${selector} should not be visible`);
}

test("branch tabs share search text and select only visible results by click or unique non-IME Enter", async t => {
  const { window, document, $, pending, take, search, trigger, enterText, press, choices, subjects, open } = fixture(t, "opaque+/scope");
  const localTab = $("git-branch-local"), remoteTab = $("git-branch-remote");
  const names = () => choices().map(node => node.textContent);
  const tabKey = (tab, key) => tab.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  await open({ ...repo, chatWorktree: { path: linked, detached: true, head: "deadbeef" } });
  take("history", { snapshot: "snapshot", view: "main-view" }).resolve(page("main-view", "Main tip"));
  await flush();
  assert.equal($("git-current").textContent, `Main project checkout: main · ${project}`);
  assert.equal($("git-current").querySelector("strong.git-checkout-ref").textContent, "main");
  assert.equal($("git-chat-worktree").textContent, `Active chat worktree: ${linked} · detached HEAD (deadbeef)`);

  trigger.click();
  assert.equal(document.activeElement, search);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  enterText("missing-reference");
  assert.equal($("git-branch-empty").hidden, false);
  assert.equal(press("Enter"), true);
  enterText("");
  assert.deepEqual(names(), ["main", localName]);
  assert.equal(choices().find(choice => choice.getAttribute("aria-current") === "true")?.textContent, "main");
  $("git-detail").click();
  assert.equal($("git-branch-options").hidden, true);
  assert.equal(document.activeElement, trigger);
  assert.equal(pending.length, 0, "clicking outside dismisses the picker without selecting");
  trigger.click();
  assert.equal(press("Enter"), true);
  enterText(" tIcKeT-42 ");
  assert.deepEqual(names(), [localName]);
  remoteTab.click();
  assert.equal(search.value, " tIcKeT-42 ");
  assert.deepEqual(names(), [remoteName]);
  assert.equal(remoteTab.getAttribute("aria-selected"), "true");
  assert.equal(localTab.tabIndex, -1);
  assert.equal($(localTab.getAttribute("aria-controls")).hidden, true);
  assert.equal($(remoteTab.getAttribute("aria-controls")).hidden, false);

  assert.equal(tabKey(remoteTab, "ArrowLeft"), false);
  assert.equal(document.activeElement, localTab);
  assert.equal(tabKey(localTab, "End"), false);
  assert.equal(document.activeElement, remoteTab);
  assert.equal(tabKey(remoteTab, "Home"), false);
  assert.equal(document.activeElement, localTab);
  assert.deepEqual(names(), [localName]);
  assert.equal(pending.length, 0, "searching and switching tabs do not change history");
  assert.deepEqual(subjects(), ["Main tip"]);

  choices()[0].click();
  take("history", { snapshot: "snapshot", branch: "local" }).resolve(page("local-view", "Local tip"));
  await flush();
  assert.deepEqual(subjects(), ["Local tip"]);
  assert.equal(trigger.textContent, `Viewing: ${localName}`);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(document.activeElement, trigger);

  trigger.click(); enterText("ORIGIN/feature");
  assert.deepEqual(names(), []);
  assert.equal(press("Enter"), true, "a match on the inactive tab cannot be selected");
  remoteTab.click();
  assert.deepEqual(names(), [remoteName]);
  assert.equal(press("Enter", { isComposing: true }), true);
  assert.equal(press("Enter", { keyCode: 229 }), true);
  assert.equal(pending.length, 0, "typing and IME Enter do not select the unique result");
  assert.equal(press("Escape"), false);
  assert.equal($("git-branch-options").hidden, true);
  assert.equal(document.activeElement, trigger);
  assert.equal(pending.length, 0, "Escape dismisses the picker without selecting");

  trigger.click(); remoteTab.click(); enterText("tIcKeT-42"); search.focus();
  assert.equal(press("Enter"), false, "Enter selects the unique visible match, not the Local match");
  take("history", { snapshot: "snapshot", branch: "remote" }).resolve(page("remote-view", "Remote tip"));
  await flush();
  assert.equal(pending.length, 0, "one Enter starts exactly one history request");
  assert.deepEqual(subjects(), ["Remote tip"]);
  assert.equal(trigger.textContent, `Viewing: ${remoteName}`);
  assert.equal(document.activeElement, trigger);
  assert.equal($("git-current").textContent, `Main project checkout: main · ${project}`);
  trigger.click();
  assert.equal(remoteTab.getAttribute("aria-selected"), "true", "reopening shows the viewed branch type");
  assert.equal(search.value, "");
});

test("named unborn HEAD has no history and copies the exact branch name", async t => {
  const { window, $, trigger, pending, open, subjects, visible, showWorktrees, take } = fixture(t);
  let copied;
  Object.defineProperty(window.navigator, "clipboard", { value: { writeText: async name => { copied = name; } } });
  await open({ state: "unborn", current: "new-main", checkout: { path: project, branch: "new-main" }, branches: [] });
  assert.equal(trigger.textContent, "Viewing: new-main");
  assert.equal($("git-state").textContent, "The current branch has no commits yet.");
  assert.deepEqual(subjects(), []);
  assert.equal($("git-branch-copy-current").hidden, false);
  $("git-branch-copy-current").click();
  await flush();
  assert.equal(copied, "new-main");
  assert.equal($("git-copy-status").textContent, "Copied new-main.");
  assert.equal(pending.length, 0);
  assert.equal(visible("#git-view-worktrees"), true);
  showWorktrees();
  take("worktrees").resolve({ state: "ready", worktrees: [{ path: project, primary: true, branch: "new-main" }] });
  await flush();
  assert.equal(visible("#git-worktrees-list"), true);
  assert.match($("git-worktrees-list").textContent, /Main checkout/);
});

test("a rejected chat scope is surfaced without retrying as project-only", async t => {
  const { $, pending, take, git, subjects } = fixture(t, "expired-scope");
  const opened = git.open(project);
  const message = "This chat context is no longer current. Reopen the dashboard from the active chat.";
  take("repo").reject(new Error(message));
  await opened;
  assert.equal($("git-error").textContent, message);
  assert.equal($("git-controls").hidden, true);
  assert.deepEqual(subjects(), []);
  assert.equal(pending.length, 0);
});

for (const [state, message] of [
  ["not-repo", "This project is not a Git repository."],
  ["missing", "Project directory is missing."],
]) {
  test(`repository discovery reports ${state} without exposing any Git controls`, async t => {
    const { $, take, git, document, visible, pending, dialog } = fixture(t);
    const opened = git.open(plain);
    assert.equal($("git-context").textContent, plain);
    assert.equal($("git-state").textContent, "Loading repository…");
    assertHidden(visible, gitControls);
    assert.equal(document.activeElement, $("git-close"));
    $("git-view-worktrees").click();
    assert.equal(document.activeElement, $("git-close"), "a hidden tab cannot take focus");
    const discovery = take("repo", {}, plain);
    assert.equal(pending.length, 0, "Worktrees stays lazy while discovery is pending");
    discovery.resolve({ state });
    await opened;
    assert.equal($("git-state").textContent, message);
    assert.equal(visible("#git-state"), true);
    assert.equal($("git-error").textContent, "");
    assertHidden(visible, gitControls);
    assert.equal(visible("#git-close"), true);
    assert.equal($("git-close").tabIndex, 0);
    assert.equal(document.activeElement, $("git-close"));
    $("git-close").click();
    assert.equal(dialog.open, false);
  });

  test(`Worktrees reports ${state} and invalidates unfinished Graph work`, async t => {
    const { $, take, open, document, visible, showWorktrees, subjects, pending } = fixture(t);
    await open();
    assert.equal(document.activeElement, $("git-close"), "initial branch selection does not take focus");
    const history = take("history", { snapshot: "snapshot", view: "main-view" });
    showWorktrees();
    take("worktrees").resolve({ state });
    await flush();
    assert.equal($("git-context").textContent, project);
    assert.equal($("git-worktrees-status").textContent, message);
    assert.equal(visible("#git-worktrees-status"), true);
    assert.equal(visible("#git-state"), false, "there is only one visible diagnosis");
    assertHidden(visible, gitControls);
    assert.equal(document.activeElement, $("git-close"), "focus moves off the hidden view switch");
    history.resolve(page("main-view", "Late history"));
    $("git-view-graph").click();
    await flush();
    assert.deepEqual(subjects(), []);
    assert.equal(visible("#git-worktrees-status"), true);
    assert.equal($("git-worktrees-status").textContent, message);
    assert.equal(document.activeElement, $("git-close"));
    assert.equal(pending.length, 0);
  });
}

for (const outcome of ["network failure", "unknown result"]) {
  test(`repository discovery ${outcome} is an error, not a non-repo diagnosis`, async t => {
    const { $, take, git, document, visible, pending } = fixture(t);
    const opened = git.open(project);
    const request = take("repo");
    const message = outcome === "network failure" ? "Failed to fetch" : "Unexpected response while loading the repository.";
    if (outcome === "network failure") request.reject(new TypeError(message));
    else request.resolve({ state: "unexpected" });
    await opened;
    assert.equal($("git-error").textContent, message);
    assert.equal($("git-state").textContent, "");
    assertHidden(visible, gitControls);
    assert.equal(document.activeElement, $("git-close"));
    assert.equal(pending.length, 0);
  });
}

for (const outcome of ["rejection", "unknown result"]) {
  test(`Worktrees ${outcome} leaves Graph usable and allows a fresh scoped request`, async t => {
    const { $, take, pending, open, document, visible, showWorktrees, subjects } = fixture(t, "opaque+/scope");
    await open();
    take("history", { snapshot: "snapshot", view: "main-view" }).resolve(page("main-view", "Main tip"));
    showWorktrees();
    const failed = take("worktrees");
    const message = outcome === "rejection"
      ? "This chat context is no longer current. Reopen the dashboard from the active chat."
      : "Unexpected response while loading worktrees.";
    if (outcome === "rejection") failed.reject(new Error(message));
    else failed.resolve({ state: "unexpected" });
    await flush();
    assert.equal($("git-worktrees-status").textContent, message);
    assertHidden(visible, worktreeBrowser);
    assert.equal(document.activeElement, $("git-view-worktrees"));
    assert.equal(pending.length, 0, "failure does not trigger a project-only retry");
    $("git-view-graph").click();
    assert.equal(visible("#git-history"), true);
    assert.deepEqual(subjects(), ["Main tip"]);
    showWorktrees();
    assert.equal($("git-worktrees-status").textContent, "Loading worktrees…");
    assertHidden(visible, worktreeBrowser);
    $("git-close").focus();
    showWorktrees();
    assert.equal(document.activeElement, $("git-close"), "clicking the already active view does not take focus");
    take("worktrees").resolve({ state: "ready", worktrees: [{ path: project, primary: true, branch: "main" }] });
    await flush();
    assert.equal(visible("#git-worktree-search"), true);
    assert.equal(visible("#git-worktree-detail"), true);
    assert.equal(document.activeElement, $("git-close"), "a ready list does not steal deliberately moved focus");
  });
}

for (const outcome of ["success", "failure"]) {
  function settle(request, result) {
    if (outcome === "success") request.resolve(result);
    else request.reject(new Error("stale request failed"));
  }

  test(`old initial history ${outcome} cannot replace the selected branch's history`, async t => {
    const { $, take, open, choose, subjects, trigger } = fixture(t);
    await open();
    const stale = take("history", { snapshot: "snapshot", view: "main-view" });
    choose(localName);
    take("history", { snapshot: "snapshot", branch: "local" }).resolve(page("local-view", "Local tip"));
    await flush();
    settle(stale, page("main-view", "Stale main tip", "stale-more"));
    await flush();
    assert.equal(trigger.textContent, `Viewing: ${localName}`);
    assert.deepEqual(subjects(), ["Local tip"]);
    assert.equal($("git-error").textContent, "");
    assert.equal($("git-state").textContent, "1 commits loaded.");
    assert.equal($("git-more").hidden, true);
  });

  test(`old pagination ${outcome} cannot change history, errors, or Load more while a new page is pending`, async t => {
    const { $, take, open, choose, subjects, trigger } = fixture(t);
    await open();
    take("history", { snapshot: "snapshot", view: "main-view" }).resolve(page("main-view", "Main tip", "older-main"));
    await flush();
    const more = $("git-more");
    more.click();
    const stale = take("history", { snapshot: "snapshot", view: "main-view", after: "older-main" });
    choose(remoteName);
    take("history", { snapshot: "snapshot", branch: "remote" }).resolve(page("remote-view", "Remote tip", "older-remote"));
    await flush();
    more.click();
    const current = take("history", { snapshot: "snapshot", view: "remote-view", after: "older-remote" });
    assert.equal(more.disabled, true);
    settle(stale, page("main-view", "Stale main page"));
    await flush();
    assert.deepEqual(subjects(), ["Remote tip"]);
    assert.equal(trigger.textContent, `Viewing: ${remoteName}`);
    assert.equal($("git-state").textContent, "Loading commit history…");
    assert.equal($("git-error").textContent, "");
    assert.equal(more.hidden, false);
    assert.equal(more.disabled, true, "old request cleanup must not enable the current control");
    current.resolve(page("remote-view", "Older remote commit"));
    await flush();
    assert.deepEqual(subjects(), ["Remote tip", "Older remote commit"]);
    assert.equal(more.hidden, true);
    assert.equal(more.disabled, false);
  });

  test(`closed dialog ignores late history ${outcome}`, async t => {
    const { $, take, open, dialog, subjects } = fixture(t);
    await open();
    const stale = take("history", { snapshot: "snapshot", view: "main-view" });
    $("git-close").click();
    const closedStatus = $("git-state").textContent;
    assert.equal(dialog.open, false);
    settle(stale, page("main-view", "Stale history", "stale-more"));
    await flush();
    assert.deepEqual(subjects(), []);
    assert.equal($("git-state").textContent, closedStatus);
    assert.equal($("git-error").textContent, "");
    assert.equal($("git-more").hidden, true);
  });
}

test("reopening is independent of a queued native close event and stale repository or history responses", async t => {
  const { $, take, open, git, window, dialog, subjects } = fixture(t);
  const first = git.open(project);
  const oldRepo = take("repo");
  $("git-close").click();
  await open();
  const oldHistory = take("history", { snapshot: "snapshot", view: "main-view" });
  $("git-close").click();
  await open({ ...repo, snapshot: "reopened" });
  const history = take("history", { snapshot: "reopened", view: "main-view" });
  dialog.dispatchEvent(new window.Event("close"));
  oldRepo.resolve({ state: "missing" });
  oldHistory.resolve(page("main-view", "Stale history", "stale-more"));
  await first;
  await flush();
  assert.equal(dialog.open, true);
  assert.deepEqual(subjects(), []);
  assert.equal($("git-state").textContent, "Loading commit history…");
  assert.equal($("git-controls").hidden, false);
  assert.equal($("git-more").disabled, true);
  history.resolve(page("main-view", "Reopened history"));
  await flush();
  assert.deepEqual(subjects(), ["Reopened history"]);
});

test("worktrees search/select loads categorized local changes and a category-specific line-numbered patch", async t => {
  const { $, take, open, window, dialog, pending, document, visible, showWorktrees } = fixture(t);
  await open();
  assert.equal(dialog.open, true, "opening Project Git shows the dialog");
  assert.equal(pending.filter(request => request.body.action === "worktrees").length, 0, "worktrees are not scanned on dialog entry");
  take("history", { snapshot: "snapshot", view: "main-view" }).resolve(page("main-view", "Main tip"));
  await flush();
  assert.equal(document.activeElement, $("git-close"));
  showWorktrees();
  assert.equal($("git-worktrees-status").textContent, "Loading worktrees…");
  assertHidden(visible, worktreeBrowser);
  assert.equal(document.activeElement, $("git-view-worktrees"), "a click without prefocus moves focus to the Worktrees button");
  take("worktrees").resolve({ state: "ready", worktrees: [
    { path: "/work/primary", primary: true, branch: "main" },
    { path: linked, branch: localName, taskName: "Chat Explorer Enhancement", description: "Linked fixture" },
    { path: "/work/other", branch: "release", description: "Other checkout" },
  ] });
  await flush();
  const search = $("git-worktree-search"), choices = () => [...$("git-worktrees-list").querySelectorAll("button")];
  assert.equal(document.activeElement, search);
  for (const selector of worktreeBrowser.filter(selector => selector !== "#git-worktrees-empty")) assert.equal(visible(selector), true, selector);
  search.value = "fwfaw"; search.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.equal(visible("#git-worktrees-empty"), true);
  assert.equal(visible("#git-worktree-detail"), false, "no results hides the selection prompt");
  search.value = "TICKET-42"; search.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.equal(choices().length, 1, "branch search finds the linked checkout");
  assert.equal(visible("#git-worktrees-empty"), false);
  assert.equal(visible("#git-worktree-detail"), true, "matching results restore the selection prompt");
  search.value = "linked-chat"; search.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.equal(choices().length, 1, "folder/path search finds the linked checkout");
  for (const query of ["chat explorer", "linked fixture"]) {
    search.value = query; search.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.equal(choices().length, 1, `finds the worktree by ${query}`);
    assert.match(choices()[0].textContent, /Chat Explorer Enhancement/);
  }
  search.value = "TICKET-42"; search.dispatchEvent(new window.Event("input", { bubbles: true }));
  search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  const status = take("worktree-status", { worktree: linked });
  status.resolve({ state: "ready", view: "local-view", limited: false, files: [
    { id: "stage-id", path: "both.txt", kind: "staged", status: "MM" },
    { id: "unstage-id", path: "both.txt", kind: "unstaged", status: "MM" },
    { id: "new-id", path: "new.txt", kind: "untracked", status: "??" },
  ] });
  await flush();
  const detail = $("git-worktree-detail");
  assert.ok(detail.textContent.includes(linked), "selected checkout path remains visible");
  assert.ok(detail.textContent.includes("Linked fixture"), "checkout description remains visible while inspecting changes");
  assert.deepEqual([...detail.querySelectorAll(".git-change-group h4")].map(node => node.textContent), ["Staged", "Unstaged", "Untracked"]);
  const samePath = [...detail.querySelectorAll(".git-file-name")].filter(node => node.textContent === "both.txt");
  assert.equal(samePath.length, 2, "same path remains distinct in staged and unstaged groups");
  samePath[0].click();
  const diff = take("worktree-diff", { worktree: linked, view: "local-view", file: "stage-id" });
  diff.resolve({ state: "ready", patch: `diff --git a/both.txt b/both.txt\n@@ -1 +1 @@\n-old\n+new\n` });
  await flush();
  assert.equal(detail.querySelector(".git-diff-heading").textContent, "Staged · both.txt");
  assert.deepEqual([...detail.querySelector(".git-diff .diff-line.deleted").querySelectorAll(".diff-ln")].map(node => node.textContent), ["1", ""]);
  assert.deepEqual([...detail.querySelector(".git-diff .diff-line.added").querySelectorAll(".diff-ln")].map(node => node.textContent), ["", "1"]);
  samePath[1].click();
  const unstagedDiff = take("worktree-diff", { worktree: linked, view: "local-view", file: "unstage-id" });
  unstagedDiff.resolve({ state: "ready", patch: `diff --git a/both.txt b/both.txt\n@@ -2 +2 @@\n-old working\n+new working\n` });
  await flush();
  assert.equal(detail.querySelector(".git-diff-heading").textContent, "Unstaged · both.txt");
  assert.deepEqual([...detail.querySelector(".git-diff .diff-line.deleted").querySelectorAll(".diff-ln")].map(node => node.textContent), ["2", ""]);
  assert.deepEqual([...detail.querySelector(".git-diff .diff-line.added").querySelectorAll(".diff-ln")].map(node => node.textContent), ["", "2"]);
  search.value = "no-such-worktree"; search.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.match($("git-worktrees-empty").textContent, /No registered worktrees match/);
  assert.equal(visible("#git-worktrees-empty"), true);
  assert.equal(visible("#git-worktrees-list"), false);
  assert.equal(visible("#git-worktree-detail"), false, "no results also hide an open diff");
  assert.equal(document.activeElement, search);
  search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true }));
  assert.equal(detail.querySelector(".git-diff-heading").textContent, "Unstaged · both.txt", "IME Enter does not change selection");
  search.value = ""; search.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.equal(visible("#git-worktree-detail"), true, "clearing the filter restores the open diff");
  [...detail.querySelectorAll(".git-file-name")].find(node => node.textContent === "new.txt").click();
  const untrackedDiff = take("worktree-diff", { worktree: linked, view: "local-view", file: "new-id" });
  untrackedDiff.resolve({ state: "binary" });
  await flush();
  assert.match(detail.querySelector(".git-diff").textContent, /Binary file; diff is not displayed/);
  search.value = "main"; search.dispatchEvent(new window.Event("input", { bubbles: true }));
  choices()[0].click();
  const cleanStatus = take("worktree-status", { worktree: "/work/primary" });
  cleanStatus.resolve({ state: "ready", view: "clean-view", limited: false, files: [] });
  await flush();
  assert.match(detail.textContent, /Working tree is clean/);
  assert.equal(detail.querySelectorAll(".git-change-group").length, 3, "clean checkout still shows each category");
});

test("eligible worktree copies a quoted non-forced removal command without sending a request", async t => {
  const { $, take, open, window, pending, showWorktrees } = fixture(t);
  const path = "/work/O'Brien checkout";
  let copied;
  Object.defineProperty(window.navigator, "clipboard", { value: { writeText: async value => { copied = value; } }, configurable: true });
  await open();
  take("history", { snapshot: "snapshot", view: "main-view" }).resolve(page("main-view", "Main tip"));
  await flush();
  showWorktrees();
  take("worktrees").resolve({ state: "ready", worktrees: [{ path, branch: "topic" }, { path: "/work/detached" }] });
  await flush();
  const choices = $("git-worktrees-list").querySelectorAll("button"), detail = $("git-worktree-detail");
  const copy = () => [...detail.querySelectorAll("button")].find(button => button.textContent === "Copy removal command");
  choices[0].click();
  assert.equal(copy(), undefined, "inspection must finish first");
  take("worktree-status", { worktree: path }).resolve({ state: "ready", view: "safe", files: [], removalFrom: "/work/Main Project" });
  await flush();
  const requests = pending.length;
  copy().click(); await flush();
  assert.equal(copied, "git -C '/work/Main Project' worktree remove -- '/work/O'\\''Brien checkout'");
  assert.equal(pending.length, requests);
  assert.match(detail.textContent, /Confirm the checkout is still the one you want/);
  $("git-worktrees-list").querySelectorAll("button")[1].click();
  take("worktree-status", { worktree: "/work/detached" }).resolve({ state: "ready", view: "other", files: [] });
  await flush();
  assert.equal(copy(), undefined);
  assert.match(detail.textContent, /Task not recorded/);
});

test("worktree diff command copies the selected shell-quoted path or shows it when clipboard access fails", async t => {
  const { $, take, open, window, pending, showWorktrees } = fixture(t);
  const path = "/work/O'Brien checkout";
  const command = "cd -- '/work/O'\\''Brien checkout' && git diff HEAD --";
  let copied;
  Object.defineProperty(window.navigator, "clipboard", { value: { writeText: async value => { copied = value; } }, configurable: true });
  await open();
  take("history", { snapshot: "snapshot", view: "main-view" }).resolve(page("main-view", "Main tip"));
  await flush();
  showWorktrees();
  take("worktrees").resolve({ state: "ready", worktrees: [{ path, branch: "topic" }, { path: "/work/new\nline", branch: "other" }] });
  await flush();
  const choices = $("git-worktrees-list").querySelectorAll("button");
  const detail = $("git-worktree-detail");
  choices[0].click();
  const status = take("worktree-status", { worktree: path });
  const action = detail.querySelector(".git-worktree-diff-command");
  assert.equal(action.querySelector("code").hidden, true);
  action.querySelector("button").click();
  await flush();
  assert.equal(copied, command);
  assert.match(action.querySelector('[role="status"]').textContent, /Copied/);
  status.reject(new Error("Inspection unavailable"));
  await flush();
  assert.match(detail.textContent, /Inspection unavailable/);
  Object.defineProperty(window.navigator, "clipboard", { value: undefined });
  action.querySelector("button").click();
  await flush();
  assert.equal(action.querySelector("code").hidden, false);
  assert.equal(action.querySelector("code").textContent, command);
  assert.equal(pending.length, 0, "copying the command doesn't call the server");
  choices[1].click();
  take("worktree-status", { worktree: "/work/new\nline" }).resolve({ state: "ready", view: "other-view", files: [] });
  await flush();
  assert.equal(detail.querySelector(".git-worktree-diff-command"), null, "no pasteable command for paths containing control characters");
});

test("returning to Graph invalidates Worktrees settlements without resetting history", async t => {
  const { $, take, open, subjects, document, visible, showWorktrees } = fixture(t);
  await open();
  take("history", { snapshot: "snapshot", view: "main-view" }).resolve(page("main-view", "Main tip"));
  await flush();
  const graphTab = $("git-view-graph"), worktreesTab = $("git-view-worktrees");
  showWorktrees();
  const staleSuccess = take("worktrees");
  graphTab.focus(); graphTab.click();
  staleSuccess.resolve({ state: "ready", worktrees: [{ path: "/stale/path" }] });
  await flush();
  assert.equal(visible("#git-history"), true);
  assertHidden(visible, worktreeBrowser);
  assert.equal(document.activeElement, graphTab);
  showWorktrees();
  const staleError = take("worktrees");
  graphTab.click();
  showWorktrees();
  const current = take("worktrees");
  staleError.reject(new Error("Stale Worktrees error"));
  await flush();
  assert.equal($("git-worktrees-status").textContent, "Loading worktrees…");
  assertHidden(visible, worktreeBrowser);
  assert.equal(document.activeElement, worktreesTab);
  current.resolve({ state: "ready", worktrees: [{ path: linked, description: "Active work" }] });
  await flush();
  assert.equal(visible("#git-worktrees-list"), true);
  assert.match($("git-worktrees-list").textContent, /Active work/);
  assert.equal($("git-worktrees-list").querySelector("code").textContent, linked);
  assert.equal(document.activeElement, $("git-worktree-search"));
  graphTab.click();
  assert.deepEqual(subjects(), ["Main tip"]);
});

test("plain → Close → Git ignores old unavailability and a queued native close event", async t => {
  const { $, take, open, git, window, document, dialog, visible, showWorktrees } = fixture(t);
  await open();
  take("history", { snapshot: "snapshot", view: "main-view" }).resolve(page("main-view", "Old tip"));
  showWorktrees();
  const stale = take("worktrees");

  git.projectChanged(plain);
  assert.equal(dialog.open, false);
  const unavailable = git.open(plain);
  take("repo", {}, plain).resolve({ state: "not-repo" });
  await unavailable;
  assert.equal($("git-state").textContent, "This project is not a Git repository.");
  $("git-close").click();

  await open({ ...repo, snapshot: "reopened" });
  take("history", { snapshot: "reopened", view: "main-view" }).resolve(page("main-view", "New tip"));
  showWorktrees();
  const current = take("worktrees");
  dialog.dispatchEvent(new window.Event("close"));
  stale.resolve({ state: "missing" });
  await flush();
  assert.equal(dialog.open, true);
  assert.equal($("git-context").textContent, project);
  assert.equal($("git-worktrees-status").textContent, "Loading worktrees…");
  assertHidden(visible, worktreeBrowser);
  assert.equal(document.activeElement, $("git-view-worktrees"));
  current.resolve({ state: "ready", worktrees: [{ path: project, primary: true, branch: "main" }] });
  await flush();
  assert.equal(visible("#git-worktrees-list"), true);
  assert.match($("git-worktrees-list").textContent, /Main checkout/);
  assert.equal(document.activeElement, $("git-worktree-search"));
});
