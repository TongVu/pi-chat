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
    trigger.click(); enterText(name);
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

test("branch search groups case-insensitive matches; click and unique non-IME Enter each select one ref", async t => {
  const { document, $, pending, take, search, trigger, enterText, press, choices, subjects, open } = fixture(t, "opaque+/scope");
  await open({ ...repo, chatWorktree: { path: linked, detached: true, head: "deadbeef" } });
  take("history", { snapshot: "snapshot", view: "main-view" }).resolve(page("main-view", "Main tip"));
  await flush();
  assert.equal($("git-current").textContent, `Main project checkout: main · ${project}`);
  assert.equal($("git-chat-worktree").textContent, `Active chat worktree: ${linked} · detached HEAD (deadbeef)`);

  trigger.click();
  assert.equal(document.activeElement, search);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  enterText("missing-reference");
  assert.equal($("git-branch-empty").hidden, false);
  assert.equal(press("Enter"), true);
  enterText(" tIcKeT-42 ");
  const groups = [...$("git-branch-results").querySelectorAll("section")];
  assert.deepEqual(groups.map(group => [group.getAttribute("aria-label"), group.querySelector("button").getAttribute("aria-label")]), [
    ["Local", localName], ["Remote-tracking", remoteName],
  ]);
  assert.equal(press("Enter"), true);
  assert.equal(pending.length, 0, "ambiguous and empty searches do not change history");
  assert.deepEqual(subjects(), ["Main tip"]);

  choices()[0].click();
  take("history", { snapshot: "snapshot", branch: "local" }).resolve(page("local-view", "Local tip"));
  await flush();
  assert.deepEqual(subjects(), ["Local tip"]);
  assert.equal(trigger.textContent, `Viewing: ${localName}`);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(document.activeElement, trigger);

  trigger.click(); enterText("ORIGIN/feature");
  assert.deepEqual(choices().map(node => node.textContent), [remoteName]);
  assert.equal(press("Enter", { isComposing: true }), true);
  assert.equal(press("Enter", { keyCode: 229 }), true);
  assert.equal(pending.length, 0, "typing and IME Enter do not select the unique result");
  assert.equal(press("Escape"), false);
  assert.equal($("git-branch-options").hidden, true);
  assert.equal(document.activeElement, trigger);
  assert.equal(pending.length, 0, "Escape dismisses the picker without selecting");

  trigger.click(); enterText("ORIGIN/feature");
  assert.equal(press("Enter"), false);
  take("history", { snapshot: "snapshot", branch: "remote" }).resolve(page("remote-view", "Remote tip"));
  await flush();
  assert.equal(pending.length, 0, "one Enter starts exactly one history request");
  assert.deepEqual(subjects(), ["Remote tip"]);
  assert.equal(trigger.textContent, `Viewing: ${remoteName}`);
  assert.equal(document.activeElement, trigger);
  assert.equal($("git-current").textContent, `Main project checkout: main · ${project}`);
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
