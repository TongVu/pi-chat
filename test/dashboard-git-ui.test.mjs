import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate as flush } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { mountDashboardGit } from "../web/dashboard-git.js";

const html = await readFile(new URL("../web/dashboard.html", import.meta.url), "utf8");
const project = "/work/main-checkout";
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
  // Model the modal's open state; tests can deliver a queued native close event separately.
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const pending = [];
  const git = mountDashboardGit(window, { chatScope, api(path, body) {
    const request = Promise.withResolvers();
    pending.push({ path, body, ...request });
    return request.promise;
  } });
  const take = (action, payload = {}) => {
    const request = pending.shift();
    assert.ok(request, `expected a ${action} request`);
    assert.equal(request.path, "/api/dashboard/git");
    assert.deepEqual(request.body, { action, cwd: project, ...(chatScope ? { chatScope } : {}), ...payload });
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
  return { window, document, $, dialog, git, pending, take, search, trigger, enterText, press, choices, choose, subjects, open };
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
  const { window, $, trigger, pending, open, subjects } = fixture(t);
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
  const { $, take, open, window, dialog, pending } = fixture(t);
  await open();
  assert.equal(dialog.open, true, "opening Project Git shows the dialog");
  assert.equal(pending.filter(request => request.body.action === "worktrees").length, 0, "worktrees are not scanned on dialog entry");
  take("history", { snapshot: "snapshot", view: "main-view" }).resolve(page("main-view", "Main tip"));
  await flush();
  $("git-view-worktrees").click();
  take("worktrees").resolve({ state: "ready", worktrees: [
    { path: "/work/primary", primary: true, branch: "main" },
    { path: linked, branch: localName, description: "Linked fixture" },
    { path: "/work/other", branch: "release", description: "Other checkout" },
  ] });
  await flush();
  const search = $("git-worktree-search"), choices = () => [...$("git-worktrees-list").querySelectorAll("button")];
  search.value = "TICKET-42"; search.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.equal(choices().length, 1, "branch search finds the linked checkout");
  search.value = "linked-chat"; search.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.equal(choices().length, 1, "folder/path search finds the linked checkout");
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
  search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true }));
  assert.equal(detail.querySelector(".git-diff-heading").textContent, "Unstaged · both.txt", "IME Enter does not change selection");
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

test("returning to Graph invalidates the Worktrees response without resetting history", async t => {
  const { $, take, open, subjects } = fixture(t);
  await open();
  take("history", { snapshot: "snapshot", view: "main-view" }).resolve(page("main-view", "Main tip"));
  await flush();
  $("git-view-worktrees").click();
  const stale = take("worktrees");
  $("git-view-graph").click();
  $("git-view-worktrees").click();
  const current = take("worktrees");
  stale.resolve({ state: "ready", worktrees: [{ path: "/stale/path" }] });
  await flush();
  assert.equal($("git-worktrees-status").textContent, "Loading worktrees…");
  assert.equal($("git-worktrees-list").hidden, true);
  current.resolve({ state: "ready", worktrees: [{ path: linked, description: "Active work" }] });
  await flush();
  assert.match($("git-worktrees-list").textContent, /Active work/);
  assert.equal($("git-worktrees-list").querySelector("code").textContent, linked);
  $("git-view-graph").click();
  assert.deepEqual(subjects(), ["Main tip"]);
});
