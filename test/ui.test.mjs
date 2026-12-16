import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";
import { JSDOM } from "jsdom";
import { renderMarkdown } from "../src/markdown.ts";
import { startChatServer } from "../src/server.ts";
import { startChatPage } from "../web/app.js";
import { mountAgentTeam } from "../web/chat/team.js";
const logo = await readFile(new URL("../web/logo.png", import.meta.url));
// The dashboard still uses the classic shared tooltip script. Test it in the window's realm.
const tooltipScript = new Script(await readFile(new URL("../web/tooltips.js", import.meta.url), "utf8"), { filename: "web/tooltips.js" });
async function fixture(t, { chatFetch, loadNotes, setupWindow, onConnection } = {}) {
  const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  const dom = new JSDOM(html, { url: "http://127.0.0.1:12345/?tab=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa#test-token", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { window } = dom;
  setupWindow?.(window);
  const $ = (id) => window.document.getElementById(id);
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new window.Event("close")); };
  window.Range.prototype.getBoundingClientRect = () => ({ left: 100, top: 150, bottom: 170 });
  const timers = new Map();
  let timerId = 0;
  if (chatFetch) {
    window.setTimeout = (fn, delay) => {
      timers.set(++timerId, { fn, delay });
      return timerId;
    };
    window.clearTimeout = (id) => timers.delete(id);
  }
  const runTimer = (matches) => {
    const next = [...timers].find(([, { delay }]) => matches(delay));
    assert.ok(next, "expected a pending timer");
    const [id, { fn }] = next;
    timers.delete(id);
    return fn();
  };
  window.fetch = async (path, opts) => {
    if (path === "/logo.png") return { ok: true, arrayBuffer: async () => logo };
    assert.equal(opts.headers.Authorization, "Bearer test-token");
    if (path === "/api/connection") {
      onConnection?.(opts);
      return { ok: true }; // Browser-stream behavior is covered by server integration tests.
    }
    if (!chatFetch) throw new Error(`Unexpected chat request: ${path}`);
    return chatFetch(path, opts.body && JSON.parse(opts.body), opts);
  };
  tooltipScript.runInContext(dom.getInternalVMContext());
  await startChatPage(window, { tooltipFactory: window.createTooltips, loadNotes });
  const select = (start, end, target = $("response")) => {
    const range = window.document.createRange();
    const locate = (offset) => {
      const nodes = window.document.createTreeWalker(target, window.NodeFilter.SHOW_TEXT);
      let node;
      while ((node = nodes.nextNode())) {
        if (offset <= node.length) return [node, offset];
        offset -= node.length;
      }
      throw new Error("Selection offset is outside the rendered response");
    };
    range.setStart(...locate(start));
    range.setEnd(...locate(end));
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    $("response").dispatchEvent(new window.MouseEvent("mouseup"));
  };
  const add = (question) => {
    $("comment").value = question;
    $("comment-form").dispatchEvent(new window.Event("submit", { cancelable: true }));
  };
  const isPoll = (delay) => delay === 0 || delay >= 1000;
  return { window, $, select, add, poll: () => runTimer(isPoll),
    pollDelays: () => [...timers.values()].map(({ delay }) => delay).filter(isPoll),
    autosave: () => runTimer((delay) => delay > 0 && delay < 1000) };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const skillCatalog = [
  { name: "feynman", description: "Explain by analogy" },
  { name: "feedback", description: "Review work" },
];
async function skillUiFixture(t, onRequest = async () => ({ ok: true, json: async () => ({}) })) {
  const posts = [];
  const f = await fixture(t, { chatFetch: async (path, body, options) => {
    if (path === "/api/response") return { ok: true, json: async () => ({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: false, skills: skillCatalog }) };
    if (path === "/api/chat" || path === "/api/chat/stop") posts.push({ path, body });
    return onRequest(path, body, options);
  } });
  return { ...f, posts };
}

test("Main slash menu opens the skill picker, and selecting a skill does not send", async (t) => {
  const posts = [];
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/response") return { ok: true, json: async () => ({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: false, skills: [{ name: "feynman", description: "Explain by analogy" }, { name: "feedback", description: "Review work" }] }) };
    posts.push({ path, body });
    return { ok: true, json: async () => ({}) };
  } });
  const input = f.$("chat-input");
  const list = f.$("chat-skill-options");
  const key = (name, extra = {}) => input.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...extra }));
  input.value = "/skil"; input.setSelectionRange(5, 5); input.dispatchEvent(new f.window.Event("input"));
  const names = () => [...list.querySelectorAll("strong")].map((option) => option.textContent);
  assert.deepEqual(names(), ["/skill"], "a partial command suggests /skill, not individual skills");
  input.value = "/"; input.setSelectionRange(1, 1); input.dispatchEvent(new f.window.Event("input"));
  assert.deepEqual(names(), ["/model", "/thinking", "/skill"]);
  key("ArrowUp");
  key("Enter");
  assert.equal(input.value, "/skill");
  assert.equal(input.selectionStart, 6);
  assert.equal(f.window.document.activeElement, input);
  assert.equal(posts.length, 0);
  assert.equal(list.hidden, false);
  assert.deepEqual(names(), ["feynman", "feedback"]);
  assert.match(list.textContent, /feynman.*Explain by analogy/s);
  const scrolls = [];
  f.window.HTMLElement.prototype.scrollIntoView = function (options) { scrolls.push({ id: this.id, options }); };
  const staleOption = list.querySelector('[role="option"]');
  input.setSelectionRange(0, 0);
  staleOption.click();
  assert.equal(input.value, "/skill", "a stale option cannot commit after the caret moves");
  f.window.document.dispatchEvent(new f.window.Event("selectionchange"));
  assert.equal(list.hidden, true, "moving the caret away closes the picker");
  input.setSelectionRange(6, 6);
  f.window.document.dispatchEvent(new f.window.Event("selectionchange"));
  assert.equal(list.hidden, false, "moving the caret back refreshes the picker");
  input.dispatchEvent(new f.window.Event("compositionstart"));
  key("Enter"); // Deliberately unmarked: local composition state still suppresses it.
  assert.equal(input.value, "/skill");
  assert.equal(posts.length, 0);
  input.dispatchEvent(new f.window.Event("compositionend"));
  scrolls.length = 0;
  key("ArrowDown");
  assert.deepEqual(scrolls.at(-1)?.options, { block: "nearest" }, "arrow navigation scrolls the highlighted option into the bounded popup");
  key("Enter");
  assert.equal(input.value, "/skill:feedback ");
  assert.equal(f.window.document.activeElement, input);
  assert.equal(input.selectionStart, input.value.length);
  assert.equal(posts.length, 0, "picker Enter selects rather than submits");
  input.value = "/skills"; input.setSelectionRange(7, 7); input.dispatchEvent(new f.window.Event("input"));
  assert.equal(list.hidden, true);
  input.value = "/skill"; input.setSelectionRange(6, 6); input.dispatchEvent(new f.window.Event("input"));
  key("Escape");
  assert.equal(list.hidden, true);
  assert.equal(input.value, "/skill");
  input.dispatchEvent(new f.window.Event("input"));
  assert.equal(list.hidden, false, "editing permits reopening after Escape");
  input.value = "/skill"; input.setSelectionRange(6, 6); input.dispatchEvent(new f.window.Event("input"));
  const clickOption = list.querySelector('[role="option"]');
  clickOption.dispatchEvent(new f.window.MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
  assert.equal(input.value, "/skill", "pointerdown alone does not commit selection");
  clickOption.click();
  assert.equal(input.value, "/skill:feynman ", "completed click selects without sending");
  input.value += "a topic"; input.setSelectionRange(input.value.length, input.value.length); input.dispatchEvent(new f.window.Event("input"));
  key("Enter");
  await tick();
  assert.equal(posts.length, 1, "fresh Enter after selection submits exactly once");
  assert.equal(posts[0]?.body?.text, "/skill:feynman a topic");
  await f.poll(); // Reconcile the accepted turn to idle before exercising the next send.
  input.value = " /skill:feynman topic";
  input.dispatchEvent(new f.window.Event("input"));
  f.$("chat-form").dispatchEvent(new f.window.Event("submit", { bubbles: true, cancelable: true }));
  await tick();
  assert.equal(posts[1]?.body?.text, " /skill:feynman topic", "leading whitespace is preserved so the server cannot mistake it for a native invocation");
});

test("Main skill trigger rejects false-positive tokens and stale caret positions", async (t) => {
  const f = await skillUiFixture(t);
  const input = f.$("chat-input"), options = f.$("chat-skill-options");
  for (const [text, caret] of [
    ["/skills", 7], ["ask /skill", 10], [" /skill", 7], ["/skill topic", 6], ["/skill", 4],
  ]) {
    input.value = text;
    input.setSelectionRange(caret, caret);
    input.dispatchEvent(new f.window.Event("input"));
    assert.equal(options.hidden, true, `must not trigger for ${JSON.stringify(text)} at ${caret}`);
  }
  input.value = "/skill"; input.setSelectionRange(6, 6); input.dispatchEvent(new f.window.Event("input"));
  assert.equal(options.hidden, false);
  input.setSelectionRange(0, 0);
  f.window.document.dispatchEvent(new f.window.Event("selectionchange"));
  assert.equal(options.hidden, true, "caret movement invalidates current eligibility");
  assert.equal(f.posts.length, 0);
});

test("Main skill dismissal survives polling and pointerdown does not commit before click", async (t) => {
  const f = await skillUiFixture(t);
  const input = f.$("chat-input"), options = f.$("chat-skill-options");
  const key = (name) => input.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  input.value = "/skill"; input.setSelectionRange(6, 6); input.dispatchEvent(new f.window.Event("input"));
  key("Escape");
  assert.equal(options.hidden, true);
  await f.poll();
  assert.equal(options.hidden, true, "catalog refresh must not undo Escape dismissal");
  input.dispatchEvent(new f.window.Event("input"));
  assert.equal(options.hidden, false, "an edit allows suggestions again");
  const first = options.querySelector('[role="option"]');
  first.dispatchEvent(new f.window.MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
  assert.equal(input.value, "/skill", "pointerdown alone is not a selection");
  first.click();
  assert.equal(input.value, "/skill:feynman ");
  assert.equal(input.selectionStart, input.value.length);
  assert.equal(f.posts.length, 0);
});

test("Main skill picker respects IME composition and stays usable beside Agents", async (t) => {
  const posts = [];
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/response") return { ok: true, json: async () => ({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: false,
      skills: skillCatalog, team: true }) };
    if (path === "/api/chat") posts.push({ path, body });
    if (path.startsWith("/api/related-chats")) {
      const live = { id: "live", cwd: "/project", name: "Live", status: "ready" };
      const saved = { id: "saved", cwd: "/project", name: "Saved", status: "saved", canRead: true };
      return { ok: true, json: async () => path.includes("?id=saved")
        ? { liveId: live.id, current: saved, continuedFrom: [live], continuedIn: [] }
        : { liveId: live.id, current: live, continuedFrom: [], continuedIn: [saved] } };
    }
    if (path.startsWith("/api/session?")) return { ok: true, json: async () => ({ messages: [] }) };
    if (path.startsWith("/api/team")) return { ok: true, json: async () => ({ phase: "idle", revision: 0, roles: [] }) };
    if (path === "/api/activity") return { ok: true, json: async () => ({ sessions: [] }) };
    return { ok: true, json: async () => ({}) };
  } });
  const input = f.$("chat-input"), options = f.$("chat-skill-options");
  const key = (name, event = {}) => input.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...event }));
  input.value = "/skill"; input.setSelectionRange(6, 6); input.dispatchEvent(new f.window.Event("input"));
  input.dispatchEvent(new f.window.Event("compositionstart"));
  key("Enter", { isComposing: false, keyCode: 13 });
  assert.equal(input.value, "/skill");
  assert.equal(posts.length, 0);
  input.dispatchEvent(new f.window.Event("compositionend"));
  const teamToggle = f.$("team-view-toggle");
  for (let attempt = 0; teamToggle.hidden && attempt < 50; attempt++) await tick();
  assert.equal(teamToggle.hidden, false, "Teams mount is available before exercising view isolation");
  teamToggle.click();
  assert.equal(teamToggle.getAttribute("aria-expanded"), "true");
  assert.equal(f.$("team-panel").hidden, false, "opening Agents leaves the Main conversation available");
  assert.equal(input.readOnly, false);
  assert.equal(input.value, "/skill");
  teamToggle.click();
  assert.equal(teamToggle.getAttribute("aria-expanded"), "false");
  f.$("explorer-toggle").click();
  await tick();
  const saved = [...f.window.document.querySelectorAll(".session-open")].find((button) => button.textContent.includes("Saved"));
  assert.ok(saved, "saved transcript fixture is listed");
  saved.click();
  await tick();
  assert.equal(options.hidden, true);
  assert.equal(input.readOnly, true);
  assert.equal(input.value, "/skill", "switching views preserves the Main draft");
  f.$("back-to-live").click();
  assert.equal(input.value, "/skill");
  assert.equal(input.readOnly, false);
  assert.equal(posts.length, 0);
});

test("selected skill keeps its raw draft through failure, retry, and Stop-and-edit", async (t) => {
  const posts = [];
  let chatAttempts = 0;
  const f = await skillUiFixture(t, async (path, body) => {
    if (path === "/api/chat") {
      posts.push(body);
      if (++chatAttempts === 1) return { ok: false, status: 504, json: async () => ({ error: "not confirmed" }) };
      return { ok: true, json: async () => ({ stoppableRequestId: body.requestId }) };
    }
    if (path === "/api/chat/stop") return { ok: true, json: async () => ({ ok: true }) };
    return { ok: true, json: async () => ({}) };
  });
  const input = f.$("chat-input");
  input.value = "/skill:feynman optics"; input.setSelectionRange(input.value.length, input.value.length); input.dispatchEvent(new f.window.Event("input"));
  const submit = () => f.$("chat-form").dispatchEvent(new f.window.Event("submit", { bubbles: true, cancelable: true }));
  submit(); await tick(); await tick();
  assert.equal(input.value, "/skill:feynman optics", "failed confirmation retains raw command draft");
  const firstId = posts[0].requestId;
  submit(); await tick(); await tick();
  assert.equal(posts[1].requestId, firstId, "unchanged retry reuses its request ID");
  assert.equal(input.value, "", "acknowledgement clears the accepted draft");
  assert.equal(f.$("chat-send").type, "button", "accepted stoppable skill turns expose Stop-and-edit");
  f.$("chat-send").click(); await tick(); await tick();
  assert.equal(posts.at(-1).requestId, firstId);
  assert.equal(input.value, "/skill:feynman optics", "Stop-and-edit restores the raw command, not expanded skill content");
});

test("chat polls slowly when idle or hidden and only fetches changed Teams details", async (t) => {
  let visibility = "visible";
  let busy = false, teamActive = false, revision = 0;
  const requests = [];
  const json = (data) => ({ ok: true, json: async () => data });
  const f = await fixture(t, {
    setupWindow(window) {
      Object.defineProperty(window.document, "visibilityState", { get: () => visibility });
    },
    async chatFetch(path) {
      requests.push(path);
      if (path === "/api/response") return json({ mode: "chat", protocol: 2, cursor: null, messages: [], busy,
        team: true, teamPolling: { revision, active: teamActive } });
      if (path.startsWith("/api/team")) return json({ phase: teamActive ? "active" : "idle", revision, roles: [] });
      assert.fail(`Unexpected request: ${path}`);
    },
  });
  const toggle = f.$("team-view-toggle");
  for (let i = 0; toggle.hidden && i < 50; i++) await tick();
  assert.equal(toggle.hidden, false);
  assert.equal(f.$("conversation-controls").hidden, false, "live heading has its controls row even without helper support");
  assert.equal(f.$("helpers-monitor").hidden, true, "no helpersRevision means no helper monitor mount");
  assert.deepEqual(requests.splice(0), ["/api/response", "/api/team?"]);
  assert.deepEqual(f.pollDelays(), [5000]);
  await f.poll();
  assert.deepEqual(requests.splice(0), ["/api/response"], "no second idle request for Teams");

  revision++;
  teamActive = true;
  await f.poll();
  await tick();
  assert.deepEqual(requests.splice(0), ["/api/response", "/api/team?revision=0"], "hidden Teams still notices changes");
  assert.deepEqual(f.pollDelays(), [1000]);
  teamActive = false;
  busy = true;
  await f.poll();
  assert.deepEqual(f.pollDelays(), [1000], "Main chat also polls quickly while working");
  assert.deepEqual(requests.splice(0), ["/api/response"]);

  const setVisibility = (value) => {
    visibility = value;
    f.window.document.dispatchEvent(new f.window.Event("visibilitychange"));
  };
  setVisibility("hidden");
  assert.deepEqual(f.pollDelays(), [60_000]);
  busy = false;
  setVisibility("visible");
  assert.deepEqual(f.pollDelays(), [0]);
  await f.poll();
  assert.deepEqual(f.pollDelays(), [5000]);
  assert.deepEqual(requests.splice(0), ["/api/response"]);
  toggle.click();
  assert.deepEqual(requests, ["/api/team?revision=1"], "opening Teams refreshes without waiting for the timer");
});

test("Teams Context can expand without losing live content or the sidebar position", async (t) => {
  let revision = 1, feedback, verification;
  const acceptanceChecks = [{ id: "helper-stop", observe: "Stop after one helper finishes", expected: "Keep its completed finding <img src=x>" }];
  const json = (data) => ({ ok: true, json: async () => data });
  const f = await fixture(t, { async chatFetch(path) {
    if (path === "/api/response") return json({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: false,
      team: true, teamPolling: { revision, active: true } });
    if (path.startsWith("/api/team?")) return json({ phase: "active", round: 1, revision, roles: [], mainChatManaged: true,
      taskBrief: { html: "<p>A <strong>long</strong> brief</p>" },
      feedback, acceptanceChecks, verification, workspace: { cwd: "/tmp/team-workspace" } });
    assert.fail(`Unexpected request: ${path}`);
  } });
  const { $, window } = f;
  const toggle = $("team-view-toggle");
  for (let i = 0; toggle.hidden && i < 50; i++) await tick();
  assert.equal(toggle.hidden, false);
  toggle.click();
  const panel = $("team-panel"), dialog = $("team-context-dialog"), expand = $("team-expand-context");
  assert.equal(expand.hidden, true);
  $("team-context-tab").click();
  assert.equal(expand.hidden, false);
  assert.equal(expand.textContent.trim(), "");
  assert.equal(expand.getAttribute("aria-label"), "Expand context");
  assert.equal(expand.dataset.tooltip, "Expand context");
  const brief = $("team-task-brief"), workspace = $("team-workspace");
  workspace.open = true;
  panel.scrollTop = 20;
  expand.click();
  assert.equal(dialog.open, true);
  assert.equal(window.document.activeElement, $("team-close-context"));
  assert.ok(dialog.contains(brief));
  assert.equal(brief.querySelector("strong").textContent, "long");
  assert.ok(dialog.contains(workspace));
  assert.equal($("team-task-checks-status").textContent, "Checks planned");
  assert.equal($("team-task-checks-approval").hidden, true);
  assert.match($("team-task-checks-approval").textContent, /approval in the terminal.*selected tests.*not in a sandbox/);
  assert.match($("team-task-checks-list").textContent, /helper-stopObserve: Stop after one helper finishesExpected: Keep its completed finding <img src=x>/);
  assert.equal($("team-task-checks-list").querySelector("img"), null, "acceptance checks are rendered as text");

  feedback = "Reviewed while the dialog was open.";
  for (const [status, label, results] of [
    ["awaiting", "Awaiting Main verification", []],
    ["failed", "Checks failed", [{ id: "helper-stop", status: "fail", details: "The finding disappeared." }]],
    ["not-run", "Required checks not run", [{ id: "helper-stop", status: "not run", details: "Trusted transport unavailable." }]],
    ["changed", "Candidate changed · re-review required", []],
  ]) {
    revision++;
    verification = { status, results };
    await f.poll();
    await tick();
    assert.equal($("team-task-checks-status").textContent, label);
    assert.equal(dialog.contains($("team-task-checks-status")), true);
    assert.equal($("team-task-checks-approval").hidden, status !== "awaiting");
    if (results.length) assert.ok($("team-task-checks-list").textContent.includes(results[0].details));
    else assert.doesNotMatch($("team-task-checks-list").textContent, /Observed/);
    assert.equal($("team-open-result").hidden, true);
    assert.equal($("team-apply-result").hidden, true);
  }
  assert.equal(dialog.querySelector("#team-task-feedback").textContent, feedback);
  panel.scrollTop = 0;
  $("team-close-context").click();
  assert.equal(dialog.open, false);
  assert.ok($("team-context").contains(brief));
  assert.equal($("team-context-tab").getAttribute("aria-pressed"), "true");
  assert.equal(workspace.open, true);
  assert.equal(panel.scrollTop, 20);
  assert.equal(window.document.activeElement, expand);

  expand.click();
  toggle.click();
  assert.equal(dialog.open, false);
  assert.ok($("team-context").contains(brief));
  assert.equal(panel.hidden, true);
});

test("a disposed task can be followed by a fresh round-one task in the same chat", async (t) => {
  const json = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
  let snapshot = { phase: "stopped", revision: 1, taskId: "task-A", taskGeneration: 4, canStart: true, round: 1, maxRounds: 3,
    disposition: "discarded", brief: "Task A", workspace: { cwd: "/tmp/task-A" }, result: { files: "", diff: "", changedFiles: [] },
    roles: [{ id: "architect", name: "Software architect", status: "stopped" }], autoDelegate: false };
  const posts = [];
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/response") return json({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: false, team: true,
      teamPolling: { revision: snapshot.revision, active: snapshot.phase === "active" } });
    assert.ok(path.startsWith("/api/team"), `Unexpected request: ${path}`);
    if (body) posts.push(body);
    return json(snapshot);
  } });
  for (let i = 0; f.$("team-view-toggle").hidden && i < 50; i++) await tick();
  f.$("team-view-toggle").click();
  await tick();
  const architect = f.window.document.querySelector('[data-role="architect"]');
  assert.equal(architect.dataset.state, "stopped");
  assert.equal(f.$("team-open-result").hidden, false);
  assert.equal(f.$("team-new-task"), null);
  // Main supplies a fresh task snapshot; merely observing it sends no sidebar action.
  snapshot = { ...snapshot, phase: "active", taskId: "task-B", taskGeneration: 5, canStart: false, disposition: undefined,
    revision: snapshot.revision + 1, round: 1, brief: "Task B",
    roles: [{ ...snapshot.roles[0], status: "working" }], workspace: { cwd: "/tmp/task-B" }, result: undefined };
  await f.poll();
  await tick();
  assert.deepEqual(posts, []);
  assert.equal(architect.dataset.state, "working");
  assert.equal(f.$("team-open-result").hidden, true, "task B does not inherit task A's result");
  assert.equal(f.$("team-task-brief").textContent, "Task B");
  assert.equal(f.$("team-paths").textContent, "/tmp/task-B");
  f.$("team-view-toggle").click();
  assert.match(f.$("agents-team-chip").textContent, /Software architect working · Round 1 of 3/);
});

test("Agents folds and Team readers preserve Main files, note and annotation drafts", async (t) => {
  const json = (data) => ({ ok: true, json: async () => data });
  const team = { phase: "done", revision: 1, taskId: "task-A", round: 1, maxRounds: 3,
    brief: "Build the status screen", roles: [{ id: "backend", name: "Backend implementer", status: "done" }],
    result: { files: "", diff: "", changedFiles: [] } };
  const posts = [];
  const { $, window, select, poll, autosave } = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/markdown") return json(renderMarkdown(body.markdown));
    if (body) { posts.push({ path, body }); return json({ ok: true }); }
    if (path === "/api/response") return json({ mode: "chat", protocol: 2, sessionId: "live", cursor: null, busy: false, team: true,
      messages: [{ id: "a1", role: "assistant", ...renderMarkdown("Annotate this sentence.") }] });
    if (path === "/api/note") return json({ markdown: "Saved note" });
    if (path.startsWith("/api/team")) return json(team);
    return json({});
  } });
  const main = $("chat-input"), note = $("chat-note-input"), toggle = $("team-view-toggle");
  for (let i = 0; (toggle.hidden || note.value !== "Saved note") && i < 50; i++) await tick();
  assert.equal(toggle.hidden, false);
  const enter = (input, value) => { input.value = value; input.dispatchEvent(new window.Event("input")); };
  enter(main, "Unsent Main draft");
  enter(note, "Edited note");
  const file = (name) => new window.File([name], name, { type: "text/plain" });
  Object.defineProperty($("chat-file"), "files", { value: [file("picked.txt")] });
  $("chat-file").dispatchEvent(new window.Event("change"));
  for (let i = 0; $("chat-attachments").children.length !== 1 && i < 30; i++) await tick();
  assert.equal($("chat-attachments").children.length, 1);
  const drop = new window.Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(drop, "dataTransfer", { value: { files: [file("dropped.txt")], types: ["Files"] } });
  $("chat-form").dispatchEvent(drop);
  for (let i = 0; $("chat-attachments").children.length !== 2 && i < 30; i++) await tick();
  assert.equal($("chat-attachments").children.length, 2);
  select(0, 8, $("response").querySelector("[data-response-id]"));
  $("annotate-selection").click();
  enter($("comment"), "Queued annotation");
  $("save-annotation").click();
  await tick();
  $("annotations").querySelector('[aria-label="Edit annotation"]').click();
  enter($("comment"), "Pending annotation edit");

  const panel = $("team-panel"), agents = $("agents-content");
  assert.ok(toggle instanceof window.HTMLButtonElement, "keyboard activation is native");
  assert.equal(toggle.type, "button");
  assert.equal(toggle.form, $("chat-form"));
  assert.equal(panel.localName, "aside");
  assert.equal(panel.getAttribute("aria-label"), "Agents");
  assert.deepEqual([...window.document.querySelectorAll('[aria-controls~="team-panel"]')], [toggle]);
  assert.deepEqual([...panel.children], [agents]);
  for (const id of ["agents-disclosure", "agents-title", "team-task-progress", "agents-helper-summary"]) assert.equal($(id), null);
  assert.equal(panel.querySelector(":scope > details, :scope > summary"), null);
  const assertOpen = (open) => {
    assert.equal(panel.hidden, !open);
    assert.equal(toggle.getAttribute("aria-expanded"), String(open));
    assert.equal(toggle.getAttribute("aria-label"), open ? "Hide Agents" : "Open Agents");
  };
  assertOpen(false);
  toggle.click();
  assertOpen(true);
  toggle.click();
  assertOpen(false);
  $("chat-tools-toggle").click();
  assertOpen(false);
  $("chat-tools-toggle").click();
  toggle.click();
  assertOpen(true);
  $("team-context-tab").click();
  assert.match($("team-task-brief").textContent, /Build the status screen/);
  $("team-expand-context").click();
  assert.equal($("team-context-dialog").open, true);
  $("team-close-context").click();
  $("team-roster-tab").click();
  $("team-roles").querySelector('[data-role="backend"]').click();
  assert.equal($("team-conversation").hidden, false);
  $("team-role-back").click();
  $("team-open-result").click();
  assert.equal($("team-result").hidden, false);
  $("team-result-back").click();
  toggle.click();
  await poll();
  assertOpen(false);
  assert.equal($("chat-input"), main);
  assert.equal(main.readOnly, false);
  assert.equal(main.value, "Unsent Main draft");
  assert.deepEqual([...$("chat-attachments").querySelectorAll('[aria-label^="Remove"]')].map((e) => e.getAttribute("aria-label")).sort(), ["Remove dropped.txt", "Remove picked.txt"]);
  assert.equal(note.value, "Edited note");
  assert.equal($("comment").value, "Pending annotation edit");
  assert.deepEqual(posts, [], "folding and reading do not send or persist any draft");

  $("save-annotation").click();
  await autosave();
  for (let i = 0; !posts.length && i < 30; i++) await tick();
  assert.deepEqual(posts.map(({ path }) => path), ["/api/note"]);
  $("chat-send").click();
  await tick();
  assert.deepEqual(posts.map(({ path }) => path), ["/api/note", "/api/chat"]);
  assert.equal(posts[0].body.markdown, "Edited note");
  assert.equal(posts[1].body.text, "Unsent Main draft");
  assert.equal(posts[1].body.attachments.length, 2);
  assert.match($("annotations").textContent, /Pending annotation edit/);
});

test("Agents preserves roster order, card settings, and layout spacing", async (t) => {
  const json = (data) => ({ ok: true, json: async () => data });
  const workers = [["backend", "Backend implementer"], ["frontend", "Frontend implementer"],
    ["architect", "Software architect"], ["testLead", "Test Lead"]];
  const settings = Object.fromEntries(workers.map(([id]) => [id, { model: "fixture-model", effort: "medium" }]));
  let team = { phase: "idle", revision: 1, round: 0, canStart: true, roles: workers.map(([id, name]) => ({ id, name, status: "queued" })),
    settings, modelChoices: [{ key: "fixture-model", label: "Fixture model", efforts: ["medium", "high"] }] };
  const posts = [];
  const { $, window, poll } = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/response") return json({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: false,
      team: true, teamPolling: { revision: team.revision }, helpersRevision: 0 });
    if (path === "/api/helpers") return json({ revision: 0, enabled: true, cards: {} });
    if (path === "/api/team" && body) {
      posts.push(body);
      team = { ...team, revision: team.revision + 1, settings: { ...team.settings, [body.role]: body.settings } };
    }
    return json(path.startsWith("/api/team") ? team : {});
  } });
  const { document } = window;
  const toggle = $("team-view-toggle"), panel = $("team-panel"), helpers = $("helpers-monitor");
  for (let i = 0; ($("team-monitor").hidden || helpers.hidden) && i < 50; i++) await tick();
  toggle.click();
  assert.equal(panel.parentElement, document.body);
  assert.deepEqual([...$("agents-content").children], [$("team-monitor"), helpers]);
  assert.equal(helpers.hidden, false);
  assert.equal($("helpers-title").textContent, "Sub-agents");
  const wrappers = [...$("team-roles").children];
  assert.equal(wrappers.length, 5);
  assert.ok(wrappers[0].classList.contains("team-lead-wrap"));
  assert.deepEqual(wrappers.map((wrap) => {
    const card = wrap.querySelector("button.team-card");
    assert.equal(card.hidden, false);
    assert.ok(card.querySelector("svg.team-pet"));
    return [card.dataset.role, card.querySelector("strong").textContent];
  }), [["lead", "Main conversation"], ...workers]);
  assert.deepEqual(wrappers.slice(1).map((wrap) => wrap.querySelector(".team-agent-gear").getAttribute("aria-label")),
    workers.map(([, name]) => `Configure ${name} model and effort`));
  assert.equal(wrappers[0].querySelector(".team-agent-gear"), null);
  const gear = wrappers[1].querySelector(".team-agent-gear"), settingsPanel = $(gear.getAttribute("aria-controls"));
  gear.click();
  assert.equal(settingsPanel.hidden, false);
  assert.equal(settingsPanel.querySelector('[role="combobox"]').value, "Fixture model");
  settingsPanel.querySelector('button[value="high"]').click();
  await tick();
  assert.deepEqual(posts, [{ action: "settings", role: "backend", settings: { model: "fixture-model", effort: "high" } }]);
  assert.equal(settingsPanel.querySelector('button[aria-pressed="true"]').value, "high");
  $("team-context-tab").click();
  assert.equal(settingsPanel.hidden, true);
  $("team-roster-tab").click();

  const actions = $("team-result-actions");
  assert.equal(actions.hidden, true);
  assert.ok([...actions.children].every((button) => button.hidden));
  team = { ...team, revision: team.revision + 1, round: 1, phase: "done", canStart: false,
    verification: { status: "verified" }, result: { files: "", diff: "", changedFiles: [] } };
  await poll();
  await tick();
  assert.equal(actions.hidden, false);
  assert.deepEqual([...actions.children].filter((button) => !button.hidden).map(({ id }) => id), ["team-open-result"]);
  gear.click();
  assert.equal(settingsPanel.hidden, false, "settings remain readable after start");
  assert.equal(settingsPanel.querySelector('[role="combobox"]').readOnly, true);

  assert.ok(document.querySelector('link[rel="stylesheet"][href="/chat/team.css"]'));
  const css = await readFile(new URL("../web/chat/team.css", import.meta.url), "utf8");
  assert.match(css, /#team-panel\s*\{[^}]*grid-area:\s*1 \/ 3;/);
  assert.match(css, /@media \(min-width: 761px\)\s*\{\s*\.chat-page:has\(#team-panel:not\(\[hidden\]\)\)\s*\{[^}]*grid-template-columns:/);
  assert.match(css, /@media \(max-width: 760px\)\s*\{[^@]*?#team-panel\s*\{[^}]*grid-area:\s*6 \/ 1;/);
  assert.match(css, /#team-roles:not\(\[hidden\]\)\s*\{[^}]*grid-template-columns:\s*repeat\(2,/);
  assert.match(css, /#team-roles \.team-lead-wrap\s*\{[^}]*grid-column:\s*1 \/ -1;/);
  assert.match(css, /\.team-agent-wrap:not\(\.team-lead-wrap\)\s*\{[^}]*min-height:\s*126px;/);
  assert.match(css, /\.team-result-actions:not\(\[hidden\]\)\s*\{[^}]*display:\s*grid;[^}]*margin-top:/);
  assert.doesNotMatch(css, /\.team-result-actions\s*\{/);
});

test("Agents keeps concurrent warnings visible and stale verification cannot apply", async (t) => {
  const json = (data) => ({ ok: true, json: async () => data });
  const required = { id: "probe", observe: "inspect the status", expected: "Ready", disposition: "required",
    selection: { file: "test/probe.test.mjs", name: "renders Ready" } };
  const optional = { id: "visual", observe: "review spacing", expected: "readable", disposition: "optional-manual", reason: "Manual review" };
  const blocked = { id: "probe", disposition: "unsupported", reason: "No supported runner", observe: required.observe, expected: required.expected };
  let team = { taskId: "task-A", phase: "active", round: 1, revision: 1, mainChatManaged: true,
    roles: [{ id: "testLead", name: "Test Lead", status: "working" }] };
  const helper = { revision: 1, enabled: true, cards: {
    scout: { status: "working", activity: [{ kind: "search", coverage: "limited" }] },
    verifier: { status: "error", error: "Verifier could not read the fixture" },
  } };
  const posts = [];
  const { $, poll } = await fixture(t, { chatFetch: async (path, body) => {
    if (body) {
      posts.push({ path, body });
      if (body.action === "stop") return { ok: false, status: 409, json: async () => ({ error: "Could not discard this task" }) };
    }
    if (path === "/api/response") return json({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: false, team: true, helpersRevision: helper.revision,
      teamPolling: { active: team.phase === "active", revision: team.revision } });
    if (path.startsWith("/api/team")) return json(team);
    if (path === "/api/helpers") return json(helper);
    return json({});
  } });
  const advance = async (changes) => {
    team = { ...team, ...changes, revision: team.revision + 1 };
    await poll();
    await tick();
  };
  const toggle = $("team-view-toggle");
  for (let i = 0; (toggle.hidden || $("helpers-monitor").hidden || $("team-monitor").hidden) && i < 50; i++) await tick();
  toggle.click();
  assert.equal($("team-roles").querySelector('[data-role="testLead"] .team-card-state').textContent, "Working");
  assert.equal($("helpers-cards").querySelector('[data-state="working"] .helper-state').textContent, "Working");
  assert.equal($("team-status").textContent, "", "normal progress does not create a sidebar summary");
  assert.match($("helpers-status").textContent, /Scout: limited coverage.*Verifier could not read the fixture/);
  await advance({ issue: "Choose directly equivalent evidence", roles: [{ ...team.roles[0], status: "paused" }], acceptanceChecks: [blocked, optional] });
  assert.match($("team-status").textContent, /Choose directly equivalent evidence/);
  assert.equal($("team-attention-dot").hidden, false);
  toggle.click();
  assert.equal($("team-panel").hidden, true);
  for (const [id, text] of [["agents-team-chip", /Planning blocked/], ["helpers-chip", /Verifier could not read/]]) {
    const chip = $(id);
    assert.equal(chip.hidden, false);
    assert.equal(chip.closest("#team-panel"), null);
    assert.match(chip.textContent, text);
  }
  toggle.click();
  $("team-context-tab").click();
  assert.match($("team-task-checks-list").textContent, /unsupported.*Coverage note: No supported runner/s);
  assert.match($("team-task-checks-list").textContent, /optional\/manual.*not run — optional\/manual/s);
  await advance({ cancellationUnacknowledged: true,
    repair: { dispatched: 4, limit: 16, noProgress: 2, stop: "no-progress", lastMeaningful: "read changed source" } });
  assert.match($("team-attention").textContent, /cancellation not acknowledged/);
  assert.match($("team-status").textContent, /worker may still be running.*Automatic dispatches stopped: two consecutive attempts without meaningful progress/);
  $("team-roster-tab").click();
  $("team-stop").click();
  await tick();
  assert.match($("team-status").textContent, /Could not discard this task.*Choose directly equivalent evidence/);
  assert.match($("helpers-status").textContent, /Verifier could not read/);
  toggle.click();
  assert.match($("agents-team-chip").textContent, /Could not discard.*worker may still be running.*Automatic dispatches stopped/);
  assert.match($("helpers-chip").textContent, /Helpers working: Scout.*Verifier could not read/);
  toggle.click();
  $("team-context-tab").click();
  for (const [status, label] of [["awaiting", "Awaiting Main verification"], ["failed", "Checks failed"], ["not-run", "Required checks not run"], ["changed", "Candidate changed · re-review required"]]) {
    await advance({ issue: "", cancellationUnacknowledged: false, repair: undefined,
      acceptanceChecks: [required, optional], verification: { status }, result: { files: "", diff: "" }, applyToken: "old-token" });
    assert.equal($("team-task-checks-status").textContent, label);
    assert.equal($("team-task-checks-approval").hidden, status !== "awaiting");
    assert.match($("team-task-checks-list").textContent, /Frozen evidence: test\/probe.test.mjs · renders Ready/);
    assert.equal($("team-open-result").hidden, true);
    assert.equal($("team-apply-result").hidden, true);
  }
  await advance({ phase: "done", verification: { status: "verified", results: [{ id: "probe", status: "pass", details: "Rendered Ready" }] }, applyToken: "verified-token" });
  assert.match($("team-task-checks-list").textContent, /Expected: Ready.*Observed \(Pass\): Rendered Ready/s);
  $("team-roster-tab").click();
  assert.equal($("team-apply-result").hidden, false);
  $("team-apply-result").click();
  assert.equal($("team-apply-dialog").open, true);
  await advance({ applyToken: "new-token" });
  $("team-apply-confirm").click();
  assert.match($("team-apply-status").textContent, /stale/i);
  assert.deepEqual(posts, [{ path: "/api/team", body: { action: "stop", taskId: "task-A" } }], "a stale dialog cannot submit an Apply");
});

test("installing task B exits task A role transcript without changing the Main chat draft", async (t) => {
  const json = (data) => ({ ok: true, json: async () => data });
  const prose = "## Agent report\n\n- reviewed safely\n\n[good](https://example.com) [bad](javascript:alert(1)) <img src=x onerror=alert(1)>";
  const rendered = renderMarkdown(prose);
  let snapshot = { phase: "active", revision: 1, taskId: "task-A", taskGeneration: 1, canStart: false, round: 1, maxRounds: 3,
    brief: "Task A", roles: [{ id: "frontend", name: "Frontend implementer", status: "paused", pause: 1, report: prose, reportMarkdown: rendered }] };
  const roleMessages = [{ who: "Agent", text: prose, markdown: rendered }, { who: "User", text: "Keep <img> literal" }];
  const f = await fixture(t, { chatFetch: async (path) => {
    if (path === "/api/response") return json({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: false, team: true,
      teamPolling: { revision: snapshot.revision, active: true } });
    if (path.startsWith("/api/team")) return json(path.includes("role=frontend") && snapshot.taskId === "task-A"
      ? { ...snapshot, messages: roleMessages } : snapshot);
    assert.fail(`Unexpected request: ${path}`);
  } });
  f.$("team-view-toggle").click();
  await tick();
  f.$("team-roles").querySelector('[data-role="frontend"]').click();
  for (let i = 0; i < 3; i++) await tick();
  assert.equal(f.$("team-conversation").hidden, false);
  assert.match(f.$("team-transcript").textContent, /Agent report/);
  assert.ok(f.$("team-transcript").querySelector("h2"));
  assert.equal(f.$("team-transcript").querySelector('a[href="https://example.com/"]')?.textContent, "good");
  assert.equal(f.$("team-transcript").querySelectorAll("a").length, 1);
  assert.equal(f.$("team-transcript").querySelector("img, [onerror]"), null);
  assert.equal(f.$("team-transcript").querySelectorAll("section")[1].querySelector("img"), null, "non-Agent text remains plain");
  assert.equal(f.$("team-blocker-note").querySelectorAll(".team-markdown").length, 0, "duplicate paused report is not repeated");
  f.$("chat-input").value = "Keep this Main chat draft";
  assert.equal(f.$("chat-input").readOnly, true, "Main composer is guarded while inspecting a role");

  snapshot = { ...snapshot, phase: "active", revision: 2, taskId: "task-B", taskGeneration: 2, round: 1,
    brief: "Task B", roles: [{ id: "frontend", name: "Frontend implementer", status: "queued", pause: 0, report: "" }] };
  await f.poll();
  for (let i = 0; i < 3; i++) await tick();
  assert.equal(f.$("team-conversation").hidden, true, "A's transcript is hidden at the task boundary");
  assert.equal(f.$("chat-input").readOnly, false, "page controls return to Main chat");
  assert.equal(f.$("chat-input").value, "Keep this Main chat draft");
});

test("Teams role views render safe Markdown for Agent responses and paused reports without stale content", async (t) => {
  const makeText = (heading, detail) => [`## ${heading}`, "", `- ${detail}`, "", "[good](https://example.com) [bad](javascript:alert(1))", "", "<img src=x onerror=alert(1)>"].join("\n");
  const transcriptA = makeText("Task A agent", "same as paused report");
  const transcriptB = makeText("Task B agent", "new task response");
  const backendA = makeText("Task A Backend agent", "backend response");
  const backendB = makeText("Task B Backend agent", "replacement backend response");
  const reportB = makeText("Distinct paused report", "needs a decision");
  const userText = "User input <img src=x> remains plain.";
  let state = { taskId: "task-A", revision: 1, report: transcriptA, messages: [{ who: "Agent", text: transcriptA }, { who: "User", text: userText }] };
  const roles = () => [
    { id: "frontend", name: "Frontend implementer", status: "paused", pause: 1, report: state.report, model: "openai/gpt-6-luna", effort: "high" },
    { id: "backend", name: "Backend implementer", status: "done", pause: 0, report: "", model: "openai/gpt-6-luna", effort: "high" },
  ];
  const team = {
    snapshot(role) {
      const roleMessages = role === "frontend" ? state.messages : role === "backend"
        ? [{ who: "Agent", text: state.taskId === "task-A" ? backendA : backendB }, { who: "User", text: userText }] : undefined;
      return { phase: "active", revision: state.revision, taskId: state.taskId, taskGeneration: state.revision,
        round: 1, maxRounds: 3, canStart: false, brief: "Preview role", mainChatManaged: true,
        roles: roles(), settings: { frontend: { model: "openai/gpt-6-luna", effort: "high" }, backend: { model: "openai/gpt-6-luna", effort: "high" } },
        modelChoices: [{ key: "openai/gpt-6-luna", label: "GPT-6 Luna", efforts: ["high"] }], messages: roleMessages && structuredClone(roleMessages) };
    },
  };
  const server = await startChatServer({ chat: { team }, closeTeamOnClose: false });
  t.after(server.close);
  const url = new URL(server.url), origin = url.origin;
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: origin };
  let holdRole = false, releaseStale;
  const api = async (path, body) => {
    const response = await fetch(new URL(path, origin), { method: body ? "POST" : "GET",
      headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status });
    if (!body && path.includes("role=") && holdRole) {
      holdRole = false;
      return new Promise((resolve) => { releaseStale = () => resolve(data); });
    }
    return data;
  };
  const page = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  const dom = new JSDOM(page, { url: server.url });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new window.Event("close")); };
  const authenticatedRole = await api("/api/team?role=frontend");
  assert.equal(authenticatedRole.messages[0].text, transcriptA);
  assert.equal(authenticatedRole.roles[0].report, transcriptA);
  assert.equal(authenticatedRole.messages[1].text, userText);
  const ui = mountAgentTeam(window, { api, onViewChange() {} });
  await ui.refresh(true);
  ui.showHelpers();
  window.document.getElementById("team-view-toggle").click();
  window.document.querySelector('#team-roles [data-role="frontend"]').click();
  for (let i = 0; i < 5; i++) await tick();
  const firstRow = window.document.querySelector("#team-transcript section");
  assert.equal(window.document.getElementById("team-blocker-note").querySelectorAll(".team-markdown").length, 0, "a paused report duplicated in the Agent transcript is shown only once");
  await ui.refresh(true);
  assert.equal(window.document.querySelector("#team-transcript section"), firstRow, "an unchanged poll preserves rendered transcript rows");
  releaseStale = undefined;
  holdRole = true;
  void ui.refresh(true);
  for (let i = 0; i < 20 && !releaseStale; i++) await tick();
  assert.equal(typeof releaseStale, "function", "role transcript was returned through the authenticated Teams API");
  window.document.querySelector('#team-roles [data-role="backend"]').click();
  for (let i = 0; i < 5; i++) await tick();
  assert.match(window.document.getElementById("team-transcript").textContent, /Task A Backend agent/);
  releaseStale();
  for (let i = 0; i < 3; i++) await tick();
  assert.match(window.document.getElementById("team-transcript").textContent, /Task A Backend agent/);
  assert.doesNotMatch(window.document.getElementById("team-transcript").textContent, /Task A agent/);
  releaseStale = undefined;
  holdRole = true;
  void ui.refresh(true);
  for (let i = 0; i < 20 && !releaseStale; i++) await tick();
  assert.equal(typeof releaseStale, "function");
  state = { taskId: "task-B", revision: 2, report: reportB, messages: [{ who: "Agent", text: transcriptB }, { who: "User", text: userText }] };
  await ui.refresh(true);
  releaseStale();
  for (let i = 0; i < 3; i++) await tick();
  assert.doesNotMatch(window.document.getElementById("team-transcript").textContent, /Task A Backend agent/);
  window.document.querySelector('#team-roles [data-role="frontend"]').click();
  for (let i = 0; i < 5; i++) await tick();
  const transcript = window.document.getElementById("team-transcript");
  const agentBody = transcript.querySelector("section .team-markdown");
  assert.ok(agentBody.matches(".markdown-body"));
  assert.ok(agentBody.querySelector("h2"));
  assert.equal(agentBody.querySelectorAll("a").length, 1);
  assert.equal(agentBody.querySelector("img, [onerror]"), null);
  assert.equal(transcript.querySelectorAll("section")[1].querySelector("img"), null);
  assert.equal(window.document.getElementById("team-blocker-note").querySelectorAll(".team-markdown").length, 1, "distinct paused report is rendered once");
  const reportBody = window.document.getElementById("team-blocker-note").querySelector(".team-markdown");
  assert.ok(reportBody.querySelector("h2"));
  assert.equal(reportBody.querySelectorAll("a").length, 1);
  assert.equal(reportBody.querySelector("img, [onerror]"), null);
  assert.equal(window.document.getElementById("team-blocker-note").querySelector(":scope > p")?.textContent, "See Main chat for the next step.", "fixed blocker guidance stays plain");
  assert.match(transcript.textContent, /Task B agent/);
  assert.equal(state.messages[0].text, transcriptB, "raw transcript text remains unchanged");
});

test("Main shows a collapsed, inert preview of a helper review packet before approval", async (t) => {
  const diff = "diff --git a/task.js b/task.js\n+<img src=x onerror=alert(1)>";
  const f = await fixture(t, { chatFetch: async (path) => {
    assert.equal(path, "/api/response");
    return { ok: true, json: async () => ({ mode: "chat", protocol: 2, cursor: null, busy: false, messages: [
      { id: "review", role: "helper-review", preview: { source: "linked checkout", jobs: [{ id: "verifier", brief: "Review task routing" }], diff, context: "Caller excerpt" } },
    ] }) };
  } });
  const card = f.$("response").querySelector(".helper-review-turn");
  assert.match(card.textContent, /does not start a helper.*Run helper review/s);
  assert.equal(card.querySelector("details").open, false);
  assert.ok(card.querySelector("pre").textContent.includes(diff));
  assert.equal(card.querySelector("img"), null);
});

test("Auto-delegate to Teams sits beside Teams and reflects the chat preference", async (t) => {
  let enabled = false;
  const posts = [];
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/response") return { ok: true, json: async () => ({ mode: "chat", protocol: 2, team: true, cursor: null, busy: false, messages: [
      { id: "draft", role: "team-delegation", started: false, text: "Add <img> literally.\n\nAttachments:\nreference.png" },
    ] }) };
    assert.match(path, /^\/api\/team\??/);
    if (body) {
      posts.push(body);
      enabled = body.enabled;
    }
    return { ok: true, json: async () => ({ phase: "idle", revision: 0, canStart: true, roles: [], autoDelegate: enabled }) };
  } });
  const control = f.$("team-auto-delegate");
  for (let i = 0; control.hidden && i < 50; i++) await tick();
  assert.equal(control.hidden, false);
  assert.equal(control.previousElementSibling, f.$("team-view-toggle"));
  assert.equal(control.getAttribute("role"), "switch");
  assert.equal(control.getAttribute("aria-label"), "Auto-delegate to Teams");
  assert.equal(control.getAttribute("aria-checked"), "false");
  const card = f.$("response").querySelector(".team-delegation-turn");
  assert.match(card.textContent, /Team brief to review.*Add <img> literally/s);
  assert.equal(card.querySelector("img"), null);
  control.click();
  assert.equal(control.disabled, true);
  await tick();
  assert.equal(control.getAttribute("aria-checked"), "true");
  control.click();
  await tick();
  assert.equal(control.getAttribute("aria-checked"), "false");
  assert.deepEqual(posts, [{ action: "auto-delegate", enabled: true }, { action: "auto-delegate", enabled: false }]);
  assert.equal(f.$("team-panel").hidden, true, "switching the preference does not open or start Teams");
});

test("the composer model picker shows supported efforts and only allows changes while idle", async (t) => {
  const sol = { key: "openai/sol", provider: "openai", label: "Sol" };
  const luna = { key: "openai/luna", provider: "openai", label: "Luna" };
  const models = [sol, luna];
  let current = { model: sol, models, effort: "medium", efforts: ["low", "medium", "high"] };
  let busy = true;
  const changes = [];
  const finish = Promise.withResolvers();
  const json = (data, code = 200) => ({ ok: code === 200, status: code, json: async () => data });
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/response") return json({ mode: "chat", protocol: 2, cursor: null, messages: [], busy });
    assert.equal(path, "/api/session/model");
    if (body) {
      changes.push(body);
      if (body.model === luna.key) {
        await finish.promise;
        current = { model: luna, models, effort: "high", efforts: ["low", "high", "xhigh", "max"] };
      } else if (current.efforts.includes(body.effort)) current = { ...current, effort: body.effort };
      else return json({ error: "Pi is busy" }, 409);
    }
    return json(current);
  } });
  const toggle = f.$("chat-model-toggle");
  const panel = f.$("chat-model-panel");
  const model = f.$("chat-model");
  const efforts = f.$("chat-effort");
  const effort = (level) => efforts.querySelector(`button[value="${level}"]`);
  const selectedEffort = () => efforts.querySelector('[aria-pressed="true"]')?.textContent;
  const options = f.$("chat-model-options");
  const noMatches = f.$("chat-model-no-matches");
  const type = (value) => {
    model.value = value;
    model.dispatchEvent(new f.window.Event("input"));
  };
  const key = (key) => {
    const event = new f.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    model.dispatchEvent(event);
    return event.defaultPrevented;
  };
  toggle.click();
  await tick();
  assert.equal(panel.hidden, false);
  assert.equal(model.labels[0].textContent, "👽");
  assert.equal(model.getAttribute("aria-label"), "Model");
  assert.equal(efforts.getAttribute("aria-label"), "Thinking effort");
  assert.equal(model.value, "Sol");
  assert.equal(selectedEffort(), "Medium");
  assert.equal(model.disabled, true);
  assert.ok([...efforts.children].every((button) => button.disabled));
  assert.match(f.$("chat-model-status").textContent, /Wait for Pi/);
  model.click();
  effort("high").click();
  assert.equal(options.hidden, true);
  assert.deepEqual(changes, []);
  busy = false;
  await f.poll();
  assert.equal(model.disabled, false);
  assert.ok([...efforts.children].every((button) => !button.disabled));
  const draft = f.$("chat-input");
  draft.value = "Draft for the next model";
  model.focus();
  assert.equal(model.selectionEnd, "Sol".length);
  model.click();
  assert.deepEqual([...options.children].map(({ textContent }) => textContent), ["OpenAI", "Sol", "Luna"]);
  type("missing");
  assert.equal(noMatches.hidden, false);
  assert.equal(key("Enter"), true, "Enter with no results must not submit the chat form");
  assert.deepEqual(changes, []);
  assert.equal(key("Escape"), true);
  assert.equal(noMatches.hidden, true);
  assert.equal(panel.hidden, false);
  assert.equal(model.value, "Sol");
  type("OPENAI/");
  assert.equal(model.getAttribute("aria-expanded"), "true");
  key("ArrowDown");
  key("ArrowDown");
  assert.equal(model.getAttribute("aria-activedescendant"), options.lastElementChild.id);
  assert.equal(options.lastElementChild.getAttribute("aria-selected"), "true");
  assert.equal(key("Enter"), true);
  assert.equal(options.hidden, true);
  assert.equal(model.disabled, true);
  assert.equal(f.$("chat-send").disabled, true);
  finish.resolve();
  await tick();
  assert.equal(model.value, "Luna");
  assert.deepEqual([...efforts.children].map(({ textContent }) => textContent), ["Low", "High", "Extra high", "Max"]);
  assert.equal(selectedEffort(), "High");
  assert.equal(draft.value, "Draft for the next model");
  effort("max").focus();
  effort("max").click();
  assert.equal(effort("low").getAttribute("aria-disabled"), "true");
  effort("low").click(); // Ignore other choices while applying a change.
  await tick();
  assert.equal(selectedEffort(), "Max");
  assert.equal(f.window.document.activeElement, effort("max"));
  effort("max").click(); // Selecting the active choice is a no-op.
  effort("low").click();
  await tick();
  assert.equal(selectedEffort(), "Low");
  assert.equal(draft.value, "Draft for the next model");
  model.focus();
  type("so");
  effort("low").focus();
  assert.equal(options.hidden, true);
  assert.equal(model.value, "Luna", "leaving without choosing restores the active model");
  model.focus();
  type("so");
  assert.deepEqual([...options.children].map(({ textContent }) => textContent), ["OpenAI", "Sol"]);
  options.lastElementChild.click();
  await tick();
  assert.equal(model.value, "Luna", "failed changes restore the active model");
  assert.equal(f.$("chat-model-error").textContent, "Pi is busy");
  assert.deepEqual(changes, [{ model: luna.key }, { effort: "max" }, { effort: "low" }, { model: sol.key }]);
  effort("low").dispatchEvent(new f.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(panel.hidden, true);
  assert.equal(f.window.document.activeElement, toggle);
});

test("composer slash commands open and focus the existing model and thinking controls without sending", async (t) => {
  const sol = { key: "openai/sol", provider: "openai", label: "Sol" };
  let settings = { model: sol, models: [sol], effort: "medium", efforts: ["low", "medium", "high"] };
  const changes = [];
  const messages = [];
  const json = (data) => ({ ok: true, json: async () => data });
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/response") return json({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: false });
    if (path === "/api/chat") { messages.push(body.text); return json({}); }
    assert.equal(path, "/api/session/model");
    if (body) { changes.push(body); settings = { ...settings, ...body }; }
    return json(settings);
  } });
  const input = f.$("chat-input");
  const suggestions = f.$("chat-skill-options");
  const type = (text) => {
    input.focus();
    input.value = text;
    input.setSelectionRange(text.length, text.length);
    input.dispatchEvent(new f.window.Event("input"));
  };
  const key = (key) => input.dispatchEvent(new f.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  const panel = f.$("chat-model-panel");
  const toggle = f.$("chat-model-toggle");
  type("/");
  assert.deepEqual([...suggestions.querySelectorAll("strong")].map((item) => item.textContent), ["/model", "/thinking"], "no /skill shortcut without a skill catalog");
  type("/model");
  key("Enter");
  await tick();
  assert.equal(input.value, "");
  assert.equal(panel.hidden, false);
  assert.equal(f.window.document.activeElement, f.$("chat-model"));
  assert.equal(f.$("chat-model-options").hidden, false);
  toggle.click();
  type("/th");
  suggestions.querySelector('[role="option"]').click();
  await tick();
  assert.equal(input.value, "");
  assert.equal(panel.hidden, false);
  assert.equal(f.window.document.activeElement.value, "medium");
  const high = f.$("chat-effort").querySelector('button[value="high"]');
  high.click();
  await tick();
  assert.equal(high.getAttribute("aria-pressed"), "true");
  assert.deepEqual(changes, [{ effort: "high" }]);
  toggle.click();
  type("/thinking");
  key("Escape");
  f.$("chat-send").click();
  await tick();
  assert.equal(panel.hidden, false, "submitting an exact command with the picker dismissed still opens the panel");
  assert.equal(f.window.document.activeElement, high);
  assert.deepEqual(messages, [], "commands never reach the chat endpoint");
  toggle.click();
  type("/model documentation");
  assert.equal(suggestions.hidden, true);
  key("Enter");
  await tick();
  assert.deepEqual(messages, ["/model documentation"]);
  assert.equal(panel.hidden, true);
});

test("composer shows live context usage and compacts only after confirmation while idle", async (t) => {
  const reply = { id: "a1", role: "assistant", ...renderMarkdown("An earlier reply.") };
  let busy = false;
  let usage = { tokens: 20000, contextWindow: 80000, percent: 25 };
  let posts = 0;
  const finish = Promise.withResolvers();
  const json = (data, code = 200) => ({ ok: code === 200, status: code, json: async () => data });
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/response" || path.startsWith("/api/response?")) {
      return json({ mode: "chat", protocol: 2, cursor: "a1", messages: path.includes("?") ? [] : [reply], busy, contextUsage: usage, canCompact: true });
    }
    assert.equal(path, "/api/session/compact");
    assert.deepEqual(body, {});
    if (++posts === 2) return json({ error: "Nothing to compact" }, 400);
    await finish.promise;
    return json({ ok: true });
  } });
  const context = f.$("chat-context");
  const details = f.$("chat-context-details");
  const compact = f.$("chat-compact");
  const dialog = f.$("compact-chat-dialog");
  const confirm = f.$("confirm-chat-compact");
  assert.equal(context.getAttribute("aria-label"), "Context usage: 25%");
  assert.equal(f.$("chat-context-ring").getAttribute("stroke-dasharray"), "25 100");
  context.click();
  assert.equal(details.hidden, false);
  assert.match(details.textContent, /Estimated .* tokens used \(25%\)/);
  context.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(details.hidden, true);
  compact.click();
  assert.equal(dialog.open, true);
  assert.equal(posts, 0);
  f.$("cancel-chat-compact").click();
  assert.equal(dialog.open, false);
  assert.equal(posts, 0);
  compact.click();
  busy = true;
  await f.poll();
  assert.equal(compact.disabled, true);
  assert.equal(confirm.disabled, true);
  confirm.click();
  assert.equal(posts, 0);
  busy = false;
  await f.poll();
  f.$("chat-input").value = "Keep this draft";
  confirm.click();
  assert.equal(posts, 1);
  assert.equal(compact.disabled, true);
  assert.equal(f.$("chat-send").disabled, true);
  assert.match(f.$("status").textContent, /Compacting chat/);
  finish.resolve();
  await tick();
  assert.equal(f.$("status").textContent, "Chat compacted.");
  assert.equal(f.$("chat-input").value, "Keep this draft");
  assert.equal(f.$("chat-send").disabled, false);
  usage = { tokens: null, contextWindow: 80000, percent: null };
  await f.poll();
  context.click();
  assert.match(details.textContent, /Model limit: .* tokens\. Usage is unavailable/);
  assert.equal(f.$("chat-context-ring").getAttribute("stroke-dasharray"), "0 100");
  assert.ok(f.$("response").querySelector('[data-response-id="a1"]'));
  compact.click();
  confirm.click();
  await tick();
  assert.equal(f.$("status").textContent, "Nothing to compact");
  assert.equal(f.$("status").classList.contains("error"), true);
  assert.equal(compact.disabled, false);
});

test("chat dots jump to user turns; failed questions are kept, accepted questions clear, and new replies are annotatable", async (t) => {
  const user = { id: "u1", role: "user", ...renderMarkdown("A **question** <b>posted as text</b>") };
  const assistant = (id, text) => ({ id, role: "assistant", ...renderMarkdown(text) });
  const chatResponse = (cursor, messages, busy = false) => ({ mode: "chat", protocol: 2, cursor, messages, busy });
  const json = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });
  const posts = [];
  const accept = Promise.withResolvers();
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/response") return json(chatResponse("a1", [user, assistant("a1", "**Old** reply")]));
    if (path === "/api/response?after=a1") {
      const questions = renderMarkdown("Questions about assistant response a1:\n\n### 1\n> Old\n\nWhy `old`?");
      return json(chatResponse("a2", [{ id: "u2", role: "user", ...questions }, assistant("a2", "**New** reply")]));
    }
    if (path === "/api/markdown") return json(renderMarkdown(body.markdown));
    assert.equal(path, "/api/chat");
    posts.push(body);
    if (posts.length === 1) return json({ error: "Pi is busy" }, 409);
    if (posts.length === 2) await accept.promise;
    return json({ ok: true });
  } });
  assert.equal(f.window.location.hash, "", "remove the chat token from the URL");
  assert.equal(f.window.location.search, "?tab=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "keep the dashboard tab locator");
  assert.equal(f.$("turns").children.length, 1);
  assert.equal(f.$("send").parentElement.id, "annotation-heading");
  assert.equal(f.$("send").dataset.tooltip, "Send questions (Ctrl+Enter)");
  assert.equal(f.$("send").getAttribute("aria-label"), "Send 0 questions");
  assert.equal(f.$("count").textContent, "0");
  assert.equal(f.$("send").classList.contains("chat-question-send"), true);
  assert.equal(f.$("send").querySelector(".send-icon").textContent, "🚀");
  const currentDot = () => f.$("turns").querySelector('[aria-current="location"]');
  assert.equal(currentDot(), f.$("turns").firstElementChild);
  const firstUser = f.$("response").querySelector(".user-turn");
  assert.equal(firstUser.textContent, user.text);
  assert.equal(firstUser.getAttribute("aria-label"), "Your message");
  assert.equal(firstUser.querySelector("b"), null);
  assert.equal(firstUser.querySelector("strong").textContent, "question");
  assert.equal(firstUser.querySelector("[data-response-id]"), null);
  firstUser.getBoundingClientRect = () => ({ top: 300 });
  f.$("response").getBoundingClientRect = () => ({ top: 50 });
  f.$("response").scrollTop = 20;
  f.$("turns").scrollTop = 10;
  const dot = f.$("turns").firstElementChild;
  const list = f.$("turn-list");
  const row = list.firstElementChild;
  assert.equal(list.hidden, true);
  f.$("turns").dispatchEvent(new f.window.MouseEvent("mouseenter"));
  assert.equal(list.hidden, false);
  assert.equal(row.textContent, "A question <b>posted as text</b>");
  assert.equal(row.querySelector("b"), null);
  assert.equal(row.getAttribute("aria-current"), "location");
  f.$("chat-rail").dispatchEvent(new f.window.MouseEvent("mouseleave"));
  assert.equal(list.hidden, true);
  dot.click();
  assert.equal(f.$("response").scrollTop, 270);
  assert.equal(f.$("turns").scrollTop, 10);
  assert.equal(list.hidden, false, "tapping a dot also opens the navigator");
  f.$("response").dispatchEvent(new f.window.Event("pointerdown", { bubbles: true }));
  assert.equal(list.hidden, true);
  dot.focus();
  dot.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  assert.equal(f.window.document.activeElement, row);
  row.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(f.window.document.activeElement, dot);
  assert.equal(list.hidden, true);
  dot.blur();
  const oldReply = f.$("response").querySelector('[data-response-id="a1"]');
  f.select(0, 3, oldReply);
  f.$("annotate-selection").click();
  f.add("Why old?");
  f.$("send").click();
  await tick();
  assert.match(f.$("status").textContent, /Pi is busy/);
  assert.equal(f.$("annotations").children.length, 1);
  f.$("send").click();
  assert.equal(f.$("annotations").children.length, 1);
  accept.resolve();
  await tick();
  assert.deepEqual(posts[0], posts[1]);
  assert.deepEqual(posts[1].annotations, [{ responseId: "a1", start: 0, end: 3, quote: "Old", comment: "Why old?" }]);
  assert.equal(f.$("annotations").children.length, 0);
  assert.equal(f.$("count").textContent, "0");
  await f.poll();
  assert.equal(f.$("turns").children.length, 2);
  assert.equal(currentDot(), f.$("turns").lastElementChild);
  const transcript = f.$("response");
  Object.defineProperties(transcript, { scrollHeight: { value: 1000 }, clientHeight: { value: 400 } });
  firstUser.getBoundingClientRect = () => ({ top: 62 - transcript.scrollTop });
  const sentQuestions = transcript.querySelectorAll(".user-turn")[1];
  assert.equal(sentQuestions.querySelector("h3").textContent, "1");
  assert.equal(sentQuestions.querySelector("blockquote").textContent.trim(), "Old");
  assert.equal(sentQuestions.querySelector("code").textContent, "old");
  sentQuestions.getBoundingClientRect = () => ({ top: 500 - transcript.scrollTop });
  assert.equal(list.children.length, 2);
  for (const [scrollTop, index] of [[120, 0], [450, 1]]) {
    transcript.scrollTop = scrollTop;
    transcript.dispatchEvent(new f.window.Event("scroll"));
    assert.equal(currentDot(), f.$("turns").children[index]);
    assert.deepEqual([...list.querySelectorAll("[aria-current]")], [list.children[index]]);
  }
  list.getBoundingClientRect = () => ({ top: 0, bottom: 32 });
  list.lastElementChild.getBoundingClientRect = () => ({ top: 32, bottom: 64 });
  f.$("turns").dispatchEvent(new f.window.MouseEvent("mouseenter"));
  assert.equal(list.scrollTop, 32, "opening the list reveals the current row");
  assert.equal(transcript.scrollTop, 450, "opening the list does not move the transcript");
  row.click();
  assert.equal(transcript.scrollTop, 12);
  assert.equal(currentDot(), dot);
  assert.equal(list.hidden, true);
  assert.equal(f.window.document.activeElement, transcript);
  assert.equal(transcript.querySelector('[data-response-id="a1"]'), oldReply);
  const newReply = f.$("response").querySelector('[data-response-id="a2"]');
  f.select(0, 3, newReply);
  f.$("annotate-selection").click();
  assert.equal(f.$("selected-quote").textContent, "New");
  f.add("Why new?");
  f.$("send").click();
  await tick();
  assert.notEqual(posts[2].requestId, posts[1].requestId);
  assert.equal(posts[2].annotations[0].responseId, "a2");
});

test("Add to note preserves selected reply formatting in saved Markdown and opens its preview", async (t) => {
  let markdown = "Keep this checklist.\n";
  const reply = renderMarkdown("Read **this passage**.\n\n- [Example](https://example.com)\n\n```js\nconst value = 1;\n```\n\n| A | B |\n| --- | --- |\n| x\\|y | z |");
  const posts = [];
  const f = await fixture(t, { async chatFetch(path, body) {
    const json = (data) => ({ ok: true, json: async () => data });
    if (path === "/api/response") return json({ mode: "chat", protocol: 2, sessionId: "live", cursor: "a1", busy: false,
      messages: [{ id: "a1", role: "assistant", ...reply }] });
    if (path === "/api/markdown") return json(renderMarkdown(body.markdown));
    if (path === "/api/note") {
      if (body) posts.push(markdown = body.markdown);
      return json({ markdown, attachments: [] });
    }
    assert.fail(`Unexpected request: ${path}`);
  } });
  await tick();
  const input = f.$("chat-note-input");
  assert.equal(input.value, markdown);
  assert.deepEqual(posts, []);
  f.$("chat-note-preview-toggle").click();
  await tick();
  assert.equal(input.hidden, true);
  f.$("chat-tools-toggle").click();
  f.select(5, 17, f.$("response").querySelector('[data-response-id="a1"]'));
  const noteAction = f.$("note-selection");
  assert.equal(noteAction.hidden, false);
  noteAction.dispatchEvent(new f.window.MouseEvent("pointerdown", { bubbles: true }));
  noteAction.click();
  await tick();
  assert.equal(f.$("chat-tools-toggle").getAttribute("aria-expanded"), "true");
  assert.equal(f.$("reply-selection-actions").hidden, true);
  assert.equal(f.$("comment-dialog").open, false);
  assert.equal(input.hidden, true, "the appended selection is shown rendered");
  assert.equal(f.$("chat-note-preview").querySelector("strong").textContent, "this passage");
  assert.deepEqual(posts, ["Keep this checklist.\n\n**this passage**"]);
  f.$("chat-note-preview-toggle").click();
  assert.equal(input.hidden, false);
  assert.equal(input.value, posts[0]);

  const passage = f.$("response").querySelector('[data-response-id="a1"]');
  f.select(reply.text.indexOf("Example"), reply.text.trimEnd().length, passage);
  noteAction.click();
  await tick();
  const preview = f.$("chat-note-preview");
  assert.equal(preview.querySelector("li a").href, "https://example.com/");
  assert.equal(preview.querySelector("pre code.language-js").textContent.trimEnd(), "const value = 1;");
  assert.deepEqual([...preview.querySelectorAll("td")].map((cell) => cell.textContent), ["x|y", "z"]);
  assert.equal(preview.querySelector("button"), null, "transcript copy controls are not included");
  f.$("chat-note-preview-toggle").click();

  const fullNote = "x".repeat(input.maxLength);
  input.value = fullNote;
  f.select(5, 17, f.$("response").querySelector('[data-response-id="a1"]'));
  noteAction.click();
  await tick();
  assert.equal(input.value, fullNote);
  assert.match(f.$("chat-note-status").textContent, /32,000-character limit/);
  assert.equal(posts.length, 2, "oversized additions do not save");
});

test("selecting a reply offers an annotation by click or Enter without blocking copy", async (t) => {
  const f = await fixture(t, { chatFetch: async () => ({ ok: true, json: async () => ({
    mode: "chat", protocol: 2, cursor: "a1", busy: false,
    messages: [{ id: "u1", role: "user", ...renderMarkdown("Your prompt") }, { id: "a1", role: "assistant", ...renderMarkdown("Read **this passage**.") }],
  }) }) });
  const transcript = f.$("response");
  const reply = transcript.querySelector('[data-response-id="a1"]');
  const action = f.$("annotate-selection");
  const actions = f.$("reply-selection-actions");
  const dialog = f.$("comment-dialog");
  const { document } = f.window;
  const selection = f.window.getSelection();
  const pressEnter = (target = document.body, modifiers = {}) => {
    const event = new f.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...modifiers });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert.equal(actions.hidden, true);
  assert.equal(f.$("note-selection").hidden, true, "no note shortcut without a savable note");
  assert.equal(pressEnter(), false, "Enter without a selection is not intercepted");
  f.select(0, 4, transcript.querySelector(".user-turn"));
  assert.equal(actions.hidden, true, "user messages are not annotatable");
  assert.equal(pressEnter(), false);
  f.select(5, 17, reply);
  assert.equal(actions.hidden, false);
  assert.equal(actions.style.left, "100px");
  assert.equal(dialog.open, false);
  assert.equal(selection.toString(), "this passage");
  const copy = new f.window.Event("copy", { bubbles: true, cancelable: true });
  reply.dispatchEvent(copy);
  assert.equal(copy.defaultPrevented, false);
  assert.equal(selection.toString(), "this passage");
  f.$("chat-input").dispatchEvent(new f.window.MouseEvent("pointerdown", { bubbles: true }));
  assert.equal(actions.hidden, true);
  assert.equal(dialog.open, false);
  f.window.document.dispatchEvent(new f.window.Event("selectionchange"));
  assert.equal(actions.hidden, true, "clicking away dismisses even if the selection is still present");
  f.select(5, 17, reply);
  selection.removeAllRanges();
  f.window.document.dispatchEvent(new f.window.Event("selectionchange"));
  assert.equal(actions.hidden, true, "clearing the selection also dismisses the action");
  f.select(5, 17, reply);
  f.window.document.dispatchEvent(new f.window.KeyboardEvent("keyup", { key: "Escape" }));
  assert.equal(actions.hidden, true);
  f.window.document.dispatchEvent(new f.window.KeyboardEvent("keyup", { key: "Shift" }));
  assert.equal(actions.hidden, false, "keyboard selection can offer the action");
  const down = new f.window.MouseEvent("mousedown", { bubbles: true, cancelable: true });
  action.dispatchEvent(down);
  assert.equal(down.defaultPrevented, true, "pressing the action keeps the selection intact until activation");
  action.click();
  assert.equal(actions.hidden, true);
  assert.equal(dialog.open, true);
  assert.equal(f.$("selected-quote").textContent, "this passage");
  assert.equal(document.activeElement, f.$("comment"));

  dialog.close();
  document.activeElement.blur();
  f.select(5, 17, reply);
  assert.equal(action.getAttribute("aria-keyshortcuts"), "Enter");
  assert.equal(action.querySelector("kbd").textContent, "Enter");
  assert.equal(pressEnter(document.body, { shiftKey: true }), false);
  assert.equal(pressEnter(document.body, { isComposing: true }), false);
  assert.equal(pressEnter(document.body, { repeat: true }), false);
  const textarea = document.body.appendChild(document.createElement("textarea"));
  textarea.focus();
  f.select(5, 17, reply);
  assert.equal(actions.hidden, false);
  assert.equal(pressEnter(textarea), false, "Enter keeps its normal behavior in text fields");
  textarea.remove();
  assert.equal(dialog.open, false);
  f.select(5, 17, reply);
  assert.equal(pressEnter(), true);
  assert.equal(actions.hidden, true);
  assert.equal(dialog.open, true);
  assert.equal(f.$("selected-quote").textContent, "this passage");
  assert.equal(document.activeElement, f.$("comment"));
});

test("copy response uses original Markdown, copy code omits fences, and annotations use rendered text", async (t) => {
  const highlighted = "  const html = '<tag>&';\n";
  const plain = "    second block  \n";
  const user = { id: "u1", role: "user", ...renderMarkdown("```\nuser code\n```") };
  const markdown = `Copy **this reply**.\n\n\`\`\`js\n${highlighted}\`\`\`\n\n\`\`\`text\n${plain}\`\`\``;
  const reply = { id: "a1", role: "assistant", canBranch: true, markdown, ...renderMarkdown(markdown) };
  const copied = [];
  const clipboard = { writeText: async (text) => copied.push(text) };
  const f = await fixture(t, { chatFetch: async () => ({ ok: true, json: async () => ({
    mode: "chat", protocol: 2, cursor: "a1", busy: false, messages: [user, reply],
  }) }) });
  Object.defineProperty(f.window.navigator, "clipboard", { value: clipboard });
  const response = f.$("response");
  const turn = response.querySelector(".assistant-turn");
  const content = turn.querySelector('[data-response-id="a1"]');
  const footer = turn.lastElementChild;
  const copy = footer.querySelector('[aria-label="Copy response"]');
  const code = [...content.querySelectorAll('[aria-label="Copy code"]')];
  assert.ok(footer.querySelector(".reply-branch"));
  assert.equal(response.querySelector(".user-turn button"), null);
  assert.ok(content.matches(".markdown-body"));
  assert.equal(content.textContent, reply.text);
  assert.equal(content.querySelector("pre button"), null);
  assert.ok(content.querySelector(".hljs-keyword"));
  assert.equal(code.length, 2);
  assert.equal(copy.querySelector("svg").innerHTML, f.$("chat-note-copy").querySelector("svg").innerHTML);
  copy.click();
  code[0].click();
  code[1].click();
  await tick();
  assert.deepEqual(copied, [markdown, highlighted, plain]);
  assert.equal(f.$("status").textContent, "Code copied.");
  clipboard.writeText = async () => { throw new Error("Clipboard unavailable"); };
  copy.click();
  await tick();
  assert.match(f.$("status").textContent, /Could not copy to clipboard/);

  const start = reply.text.indexOf("<tag>&");
  f.select(start, start + 6, content);
  f.$("annotate-selection").click();
  assert.equal(f.$("selected-quote").textContent, "<tag>&");
});

test("sent images fetch a separate thumbnail and open a larger preview", async (t) => {
  const calls = [];
  const thumbnail = Promise.withResolvers();
  const f = await fixture(t, { chatFetch: async (path) => {
    calls.push(path);
    if (path === "/api/response") return { ok: true, json: async () => ({
      mode: "chat", protocol: 2, cursor: "u1", busy: false,
      messages: [{ id: "u1", role: "user", text: "Look at this", imageCount: 1 }],
    }) };
    assert.equal(path, "/api/image?id=u1&index=0");
    return { ok: true, blob: () => thumbnail.promise };
  } });
  f.window.URL.createObjectURL = () => "blob:mock-image";
  const button = f.$("response").querySelector('[aria-label="Preview Image 1"]');
  button.click();
  thumbnail.resolve(new f.window.Blob());
  await tick();
  assert.deepEqual(calls, ["/api/response", "/api/image?id=u1&index=0"]);
  assert.equal(button.querySelector("img").src, "blob:mock-image");
  assert.equal(f.$("image-preview").open, true);
  assert.equal(f.$("preview-image").src, "blob:mock-image");
});

test("status icon distinguishes ready, working, stopped and disconnected", async (t) => {
  let busy = false;
  let failed = false;
  let offline = false;
  const f = await fixture(t, { chatFetch: async () => {
    if (offline) throw new Error("Offline");
    return { ok: true, json: async () => ({ mode: "chat", protocol: 2, cursor: null, messages: [], busy, failed }) };
  } });
  const indicator = f.$("chat-state");
  assert.equal(indicator.dataset.state, "ready");
  assert.match(indicator.textContent, /ready for the next task/);
  const favicon = () => decodeURIComponent(f.$("app-favicon").href);
  const titleStatus = f.$("session-title-status");
  const expectStatus = (label, color, title) => {
    assert.equal(titleStatus.textContent, label);
    assert.equal(titleStatus.style.getPropertyValue("--title-status-color"), color);
    assert.ok(favicon().includes(`r="8" fill="${color}" stroke="white"`));
    assert.equal(f.window.document.title, `Pi Chat · ${title}`);
  };
  assert.ok(favicon().includes(`data:image/png;base64,${logo.toString("base64")}`), "the status badge is drawn over the supplied logo");
  expectStatus("Ready", "#2f9b69", "✓ Ready");
  busy = true;
  await f.poll();
  assert.equal(indicator.dataset.state, "working");
  assert.match(indicator.textContent, /working/);
  expectStatus("Working", "#dc4141", "🏗️ Working");
  busy = false;
  await f.poll();
  assert.equal(indicator.dataset.state, "ready");
  expectStatus("Ready", "#2f9b69", "✓ Ready");
  failed = true;
  await f.poll();
  assert.equal(indicator.dataset.state, "stopped");
  expectStatus("Stopped", "#d99b25", "🚫 Stopped");
  offline = true;
  await f.poll();
  assert.equal(indicator.dataset.state, "disconnected");
  expectStatus("Offline", "#858b91", "🔌 Offline");
});

test("the tab shows working from send through the next fresh Pi status", async (t) => {
  let post;
  let response;
  const chat = (busy = false) => ({ mode: "chat", protocol: 2, cursor: null, messages: [], busy });
  const json = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });
  const f = await fixture(t, { chatFetch: async (path) => {
    if (path === "/api/chat") return post.promise;
    assert.equal(path, "/api/response");
    return response ? response.promise : json(chat());
  } });
  const title = () => f.window.document.title;
  const readyTitle = "Pi Chat · ✓ Ready";
  const workingTitle = "Pi Chat · 🏗️ Working";
  const submit = () => f.$("chat-form").dispatchEvent(new f.window.Event("submit", { cancelable: true }));
  const input = f.$("chat-input");
  const workingComposer = () => input.closest('.chat-composer:has(#chat-state[data-state="working"])');
  assert.equal(title(), readyTitle);
  assert.equal(workingComposer(), null);
  input.value = "Hello Pi";
  post = Promise.withResolvers();
  submit();
  assert.equal(title(), workingTitle, "working is visible before Pi acknowledges the send");
  assert.equal(workingComposer(), input.closest(".chat-composer"));
  await f.poll();
  assert.equal(title(), workingTitle, "idle polls during the send do not clear working");
  post.resolve(json({ error: "Send rejected" }, 409));
  await tick();
  assert.equal(title(), readyTitle);
  assert.equal(input.value, "Hello Pi");
  assert.equal(workingComposer(), null);

  post = Promise.withResolvers();
  submit();
  response = Promise.withResolvers();
  const stalePoll = f.poll();
  post.resolve(json({ ok: true }));
  await tick();
  assert.equal(title(), workingTitle);
  response.resolve(json(chat()));
  await stalePoll;
  assert.equal(title(), workingTitle, "a poll from before acknowledgement cannot clear working");
  assert.deepEqual(f.pollDelays(), [0], "the acknowledged send queues an immediate follow-up without overlapping the stale poll");
  response = { promise: Promise.resolve(json(chat(true))) };
  await f.poll();
  assert.equal(title(), workingTitle);
  assert.ok(workingComposer());
  response = undefined;
  await f.poll();
  assert.equal(title(), readyTitle);
  assert.equal(workingComposer(), null);
});

test("two live chats keep their session name first regardless of shared status", async (t) => {
  let secondBusy = false;
  const response = (sessionName, busy) => ({
    ok: true, json: async () => ({ mode: "chat", protocol: 2, cursor: null, messages: [], sessionName, busy }),
  });
  const first = await fixture(t, { chatFetch: async () => response("Fix markdown overflow", false) });
  const second = await fixture(t, { chatFetch: async () => response("Merging renovate PRs", secondBusy) });
  assert.equal(first.window.document.title, "Fix markdown overflow · ✓ Ready");
  assert.equal(second.window.document.title, "Merging renovate PRs · ✓ Ready");
  secondBusy = true;
  await second.poll();
  assert.equal(first.window.document.title, "Fix markdown overflow · ✓ Ready");
  assert.equal(second.window.document.title, "Merging renovate PRs · 🏗️ Working");
});

test("chat tab follows the Pi session name and moves chat controls out of the header", async (t) => {
  let sessionName = "Live browser chat feature";
  const f = await fixture(t, { chatFetch: async () => ({
    ok: true, json: async () => ({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: false, sessionName }),
  }) });
  assert.equal(f.window.document.title, `${sessionName} · ✓ Ready`);
  assert.equal(f.$("page-intro").hidden, true);
  assert.equal(f.$("chat-state").hidden, false);
  assert.equal(f.$("chat-state").parentElement, f.$("chat-form").querySelector(".actions"));
  assert.equal(f.$("chat-state").nextElementSibling, f.$("chat-status-actions"));
  assert.equal(f.$("status").parentElement, f.$("chat-status-actions"));
  assert.equal(f.$("explorer-toggle").parentElement, f.$("session-title-pill"));
  assert.equal(f.$("turns").parentElement, f.$("chat-rail"));
  assert.equal(f.$("status").textContent, "");

  sessionName = "Renamed <em>chat</em>";
  await f.poll();
  assert.equal(f.window.document.title, `${sessionName} · ✓ Ready`);

  sessionName = undefined;
  await f.poll();
  assert.equal(f.window.document.title, "Pi Chat · ✓ Ready");
});

test("the chat controls logo opens the dashboard with both sidebars closed and keeps the chat draft", async (t) => {
  const calls = [];
  const result = Promise.withResolvers();
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/dashboard/open") {
      calls.push(body);
      return result.promise;
    }
    assert.equal(path, "/api/response");
    return { ok: true, json: async () => ({ mode: "chat", protocol: 2, messages: [], busy: false }) };
  } });
  const button = f.$("open-dashboard");
  const original = f.window.location.href;
  const controls = f.$("session-title-pill");
  assert.equal(controls.firstElementChild, button);
  assert.equal(button.querySelector("img").getAttribute("src"), "/logo.png");
  f.$("chat-tools-toggle").click();
  assert.equal(f.$("chat-tools-toggle").getAttribute("aria-expanded"), "false");
  assert.equal(f.$("chat-explorer").hidden, true);
  assert.equal(controls.hidden, false);
  assert.equal(button.hidden, false);
  f.$("chat-input").value = "Keep my draft";
  button.click();
  assert.equal(button.disabled, true);
  assert.deepEqual(calls, [{}]);
  result.resolve({ ok: true, json: async () => ({ ok: true }) });
  await tick();
  assert.equal(button.disabled, false);
  assert.equal(f.window.location.href, original);
  assert.equal(f.$("chat-input").value, "Keep my draft");
});

test("the icon-only terminal button requests focus for the live chat and reports errors", async (t) => {
  const result = Promise.withResolvers();
  const requests = [];
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/session/focus-terminal") {
      requests.push(body);
      return result.promise;
    }
    assert.equal(path, "/api/response");
    return { ok: true, json: async () => ({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: true }) };
  } });
  const focus = f.$("focus-terminal");
  assert.equal(focus.parentElement, f.$("session-title-pill"));
  assert.ok(focus.querySelector('svg[aria-hidden="true"]'));
  assert.equal(focus.getAttribute("aria-label"), "Switch to Terminal");
  focus.click();
  assert.equal(focus.disabled, true);
  assert.deepEqual(requests, [{}]);
  result.resolve({ ok: false, status: 400, json: async () => ({ error: "Kitty needs a local remote-control socket." }) });
  await tick();
  assert.equal(focus.disabled, false);
  assert.match(f.$("status").textContent, /Kitty needs a local remote-control socket/);
});

test("chat shortcuts use Ctrl on Linux and Option on macOS", async (t) => {
  for (const isMac of [false, true]) {
    await t.test(isMac ? "macOS" : "Linux", (t) => checkChatShortcuts(t, isMac));
  }
});

async function checkChatShortcuts(t, isMac) {
  const terminal = Promise.withResolvers();
  const requests = [];
  const json = (data) => ({ ok: true, json: async () => data });
  const f = await fixture(t, {
    setupWindow(window) {
      Object.defineProperty(window.navigator, "platform", { value: isMac ? "MacIntel" : "Linux x86_64" });
    },
    async chatFetch(path, body) {
      if (path === "/api/response") return json({ mode: "chat", protocol: 2, cursor: null, messages: [], team: true });
      if (path === "/api/related-chats") return json({ liveId: "live", current: { id: "live", cwd: "/work", status: "ready" }, continuedFrom: [], continuedIn: [] });
      if (path.startsWith("/api/team?")) return json({ phase: "idle", revision: 0, roles: [] });
      assert.equal(path, "/api/session/focus-terminal");
      requests.push(body);
      return terminal.promise;
    },
  });
  const { document } = f.window;
  const press = (key, options = {}) => {
    const event = new f.window.KeyboardEvent("keydown", {
      key: key === "A" ? (isMac ? "Å" : "A") : (isMac ? "⁄€‹" : "!@#")[key - 1],
      code: key === "A" ? "KeyA" : `Digit${key}`,
      ctrlKey: !isMac, altKey: isMac, shiftKey: true, bubbles: true, cancelable: true, ...options,
    });
    document.activeElement.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const input = f.$("chat-input");
  const left = f.$("chat-tools-toggle");
  const right = f.$("explorer-toggle");
  input.focus();
  input.value = "Keep my draft";
  const modifier = isMac ? "Option" : "Ctrl";
  for (const [index, button] of [f.$("focus-terminal"), left, right].entries()) {
    assert.equal(button.getAttribute("aria-keyshortcuts"), `${isMac ? "Alt" : "Control"}+Shift+${index + 1}`);
    assert.equal(button.dataset.tooltip, `${button.getAttribute("aria-label")} (${modifier}+Shift+${index + 1})`);
  }
  assert.equal(press(2, { ctrlKey: isMac, altKey: !isMac }), false);
  assert.equal(press(2, { ctrlKey: true, altKey: true }), false);
  assert.equal(press(2, { shiftKey: false }), false);
  assert.equal(left.getAttribute("aria-expanded"), "true");
  assert.equal(press(2), true);
  assert.equal(left.getAttribute("aria-expanded"), "false");
  assert.equal(left.dataset.tooltip, `Expand notes and annotations (${modifier}+Shift+2)`);
  assert.equal(press(2, { repeat: true }), true);
  assert.equal(left.getAttribute("aria-expanded"), "false");
  assert.equal(press(2), true);
  assert.equal(left.getAttribute("aria-expanded"), "true");
  assert.equal(press(3), true);
  assert.equal(f.$("chat-explorer").hidden, false);
  assert.equal(document.activeElement, f.$("explorer-dashboard"));
  assert.equal(press(3), true);
  assert.equal(f.$("chat-explorer").hidden, true);
  assert.equal(document.activeElement, right);
  const agents = f.$("team-view-toggle");
  for (let attempt = 0; agents.hidden && attempt < 50; attempt++) await tick();
  assert.equal(agents.hidden, false);
  const panel = f.$("team-panel");
  assert.equal(agents.getAttribute("aria-keyshortcuts"), `${isMac ? "Alt" : "Control"}+Shift+A`);
  assert.equal(agents.dataset.tooltip, `Open Agents (${modifier}+Shift+A)`);
  input.focus();
  assert.equal(press("A", { ctrlKey: isMac, altKey: !isMac }), false);
  assert.equal(press("A", { isComposing: true }), false);
  assert.equal(panel.hidden, true);
  assert.equal(press("A"), true);
  assert.equal(panel.hidden, false);
  assert.equal(document.activeElement, input);
  assert.equal(agents.dataset.tooltip, `Hide Agents (${modifier}+Shift+A)`);
  assert.equal(press("A", { repeat: true }), true);
  assert.equal(panel.hidden, false);
  assert.equal(press("A"), true);
  assert.equal(panel.hidden, true);
  assert.equal(agents.dataset.tooltip, `Open Agents (${modifier}+Shift+A)`);
  const dialog = f.$("comment-dialog");
  dialog.showModal();
  f.$("comment").focus();
  assert.equal(press(1), false);
  assert.equal(press("A"), false);
  assert.equal(panel.hidden, true);
  dialog.close();
  input.focus();
  assert.equal(press(1, { isComposing: true }), false);
  assert.deepEqual(requests, []);
  assert.equal(press(1), true);
  press(1);
  assert.deepEqual(requests, [{}], "the terminal action cannot run twice while in progress");
  assert.equal(input.value, "Keep my draft");
  assert.equal(document.activeElement, input);
  terminal.resolve(json({}));
  await tick();
}

test("composer, sidebar, and dialog controls share the Switch to Terminal tooltip", async (t) => {
  const f = await fixture(t, { chatFetch: async () => ({ ok: true, json: async () => ({
    mode: "chat", protocol: 2, cursor: null, messages: [],
  }) }) });
  const hover = (id) => f.$(id).dispatchEvent(new f.window.MouseEvent("mouseenter"));
  const preview = () => f.$("message-preview");
  hover("focus-terminal");
  const tooltipClass = preview().className;
  const expand = f.$("chat-expand");
  const bottom = f.window.innerHeight;
  expand.getBoundingClientRect = () => ({ left: 60, right: 86, top: bottom - 40, bottom: bottom - 8 });
  hover("chat-expand");
  assert.equal(preview().className, tooltipClass);
  assert.equal(preview().textContent, "Expand message composer");
  assert.equal(preview().style.top, `${bottom - 48}px`, "near the bottom the tooltip opens above the control");
  expand.click();
  assert.equal(preview(), null);
  hover("chat-expand");
  assert.equal(preview().textContent, "Collapse message composer");
  assert.equal(expand.hasAttribute("title"), false);
  hover("chat-note-preview-toggle");
  assert.equal(preview().className, tooltipClass);
  assert.equal(preview().textContent, "Preview Markdown note");
  assert.equal(f.window.document.querySelectorAll("[title]").length, 0, "no native tooltips remain");
  const dialog = f.$("comment-dialog");
  dialog.showModal();
  f.$("comment-close").focus();
  assert.equal(preview().className, tooltipClass);
  assert.equal(preview().textContent, "Close annotation");
  assert.equal(preview().parentElement, dialog, "dialog tooltips render in the modal layer");
  f.window.document.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: "Escape" }));
  assert.equal(preview(), null);
});

test("clicking the live chat title opens renaming and updates the browser tab", async (t) => {
  let sessionName = "Live browser chat feature with a long name that can be truncated in the sticky session pill";
  let renamed;
  let oldServer = true;
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/session/name") {
      if (oldServer) {
        oldServer = false;
        return { ok: false, status: 404, json: async () => ({ error: "Not found." }) };
      }
      renamed = body.name;
      sessionName = renamed;
      return { ok: true, json: async () => ({ sessionName }) };
    }
    return { ok: true, json: async () => ({ mode: "chat", protocol: 2, sessionName, cursor: null, messages: [], busy: false }) };
  } });
  const pill = f.$("session-title-pill");
  const title = f.$("session-title-text");
  const terminal = f.$("focus-terminal");
  assert.equal(pill.hidden, false);
  assert.equal(f.$("team-view-toggle").hidden, true, "servers without team support do not expose the Teams control");
  assert.deepEqual([...pill.querySelectorAll("button:not([hidden])")], [f.$("open-dashboard"), title, terminal, f.$("chat-tools-toggle"), f.$("explorer-toggle")]);
  assert.equal(title.getAttribute("aria-haspopup"), "dialog");
  assert.equal(title.getAttribute("aria-label"), `Rename ${sessionName}`);
  assert.equal(title.textContent, sessionName);
  assert.equal(f.window.document.title, `${sessionName} · ✓ Ready`);
  const preview = () => f.$("message-preview");
  title.dispatchEvent(new f.window.MouseEvent("mouseenter"));
  assert.equal(title.title, "");
  assert.equal(preview().className, "message-preview");
  assert.equal(preview().textContent, `${sessionName}\nClick to rename`);
  title.dispatchEvent(new f.window.MouseEvent("mouseleave"));
  assert.equal(preview(), null);
  assert.equal(terminal.hasAttribute("title"), false);
  terminal.getBoundingClientRect = () => ({ left: 60, right: 86, top: 14, bottom: 40 });
  terminal.focus();
  assert.equal(preview().textContent, "Switch to Terminal (Ctrl+Shift+1)");
  assert.equal(preview().className, "message-preview");
  assert.equal(preview().style.top, "48px");
  assert.equal(terminal.getAttribute("aria-describedby"), preview().id);
  terminal.blur();
  assert.equal(preview(), null);
  title.focus();
  title.click();
  const input = f.$("rename-session-input");
  assert.equal(f.$("rename-session-dialog").open, true);
  assert.equal(f.window.document.activeElement, input);
  assert.equal(input.value, sessionName);
  assert.equal(preview(), null);
  input.value = "Personal repository cleanup";
  const submitRename = () => f.$("rename-session-form").dispatchEvent(new f.window.Event("submit", { cancelable: true }));
  submitRename();
  await tick();
  assert.match(f.$("rename-session-status").textContent, /run \/reload/i, "a stale server explains how to enable renaming inside the dialog");
  submitRename();
  await tick();
  assert.equal(renamed, input.value);
  assert.equal(title.textContent, renamed);
  assert.equal(title.getAttribute("aria-label"), `Rename ${renamed}`);
  assert.equal(f.window.document.title, `${renamed} · ✓ Ready`);
  assert.equal(f.$("status").textContent, "Chat renamed.");
  title.focus();
  assert.equal(preview().textContent, `${renamed}\nClick to rename`);
  assert.equal(title.getAttribute("aria-describedby"), preview().id);
  title.blur();
  assert.equal(preview(), null);
});

test("a reply can start a named subchat and show it in the explorer without changing the parent draft", async (t) => {
  const submissions = [];
  const staleRead = Promise.withResolvers();
  const parent = { id: "parent", name: "Stage Aura changes", cwd: "/work", status: "ready" };
  const child = { id: "child", name: "Fix Aura compile error", cwd: "/work", status: "saved", canRead: true };
  let relatedReads = 0;
  const f = await fixture(t, { chatFetch: async (path, body) => {
    const json = (data) => ({ ok: true, json: async () => data });
    if (path === "/api/related-chats") {
      const forkChildren = submissions.length === 2 ? [child] : [];
      if (++relatedReads === 2) await staleRead.promise;
      return json({ liveId: parent.id, current: parent, continuedFrom: [], continuedIn: [], forkChildren });
    }
    if (path === "/api/related-chats?id=child") return json({ liveId: parent.id, current: child, continuedFrom: [], continuedIn: [], forkParent: parent });
    if (path === "/api/session?id=child") return json({ messages: [{ id: "target", role: "assistant", ...renderMarkdown("Fix the missing import.") }] });
    if (path === "/api/session/branch") {
      submissions.push(body);
      if (submissions.length === 1) return { ok: false, status: 409, json: async () => ({ error: "Try again." }) };
      return { ok: true, json: async () => ({ launched: true }) };
    }

    return { ok: true, json: async () => ({ mode: "chat", protocol: 2, cursor: "later", busy: false, sessionName: "Stage Aura changes", messages: [
      { id: "target", role: "assistant", canBranch: true, ...renderMarkdown("Fix the missing import.") },
      { id: "later", role: "assistant", ...renderMarkdown("An intermediate reply without a branch action.") },
    ] }) };
  } });
  const input = f.$("chat-input");
  input.value = "Unsent draft";
  input.dispatchEvent(new f.window.Event("input"));
  const buttons = f.$("response").querySelectorAll('button[aria-label="Branch from here"]');
  assert.equal(buttons.length, 1);
  assert.ok(buttons[0].querySelector('svg[aria-hidden="true"]'));
  assert.equal(buttons[0].dataset.tooltip, "Branch from here");
  f.$("explorer-toggle").click();
  await tick();
  f.$("explorer-toggle").click();
  f.$("explorer-toggle").click(); // The second explorer request is still pending when the fork succeeds.
  assert.equal(relatedReads, 2);
  buttons[0].click();
  const dialog = f.$("branch-chat-dialog");
  const tryCancel = () => dialog.dispatchEvent(new f.window.Event("cancel", { cancelable: true }));
  assert.equal(dialog.open, true);
  assert.equal(dialog.querySelector("button"), null);
  assert.equal(dialog.querySelectorAll("input").length, 1, "Enter implicitly submits a single-input form");
  assert.equal(f.window.document.activeElement, f.$("branch-chat-name"));
  assert.equal(tryCancel(), true, "native Escape dismissal is allowed while idle");
  f.$("branch-chat-name").value = " Fix Aura compile error ";
  const submit = () => f.$("branch-chat-form").dispatchEvent(new f.window.Event("submit", { cancelable: true }));
  submit();
  submit();
  assert.equal(tryCancel(), false, "keep the dialog open while the create request is in flight");
  await tick();
  assert.equal(f.$("branch-chat-status").textContent, "Try again.");
  assert.equal(f.$("branch-chat-dialog").open, true);
  submit();
  await tick();
  assert.equal(f.$("branch-chat-dialog").open, false);
  assert.deepEqual(submissions, [{ replyId: "target", name: "Fix Aura compile error" }, { replyId: "target", name: "Fix Aura compile error" }]);
  assert.equal(f.$("session-title-text").textContent, "Stage Aura changes");
  assert.equal(f.$("subchat-origin").hidden, true, "unbranched chats do not show the subtitle");
  staleRead.resolve();
  await tick();
  const link = f.$("session-list").querySelector('button[aria-label="Branched into: Fix Aura compile error (Saved)"]');
  assert.ok(link, "the newly created child is visible without reopening the explorer");
  assert.equal(relatedReads, 3);
  link.click();
  await tick();
  assert.equal(f.$("saved-title").textContent, child.name);
  assert.match(f.$("saved-response").textContent, /Fix the missing import/);
  f.$("back-to-live").click();
  assert.equal(input.value, "Unsent draft");
});

test("a subchat marks its fork point and opens the original reply in the parent transcript", async (t) => {
  const target = { id: "target", role: "assistant", ...renderMarkdown("Original reply") };
  const followup = { id: "followup", role: "user", ...renderMarkdown("Subchat follow-up") };
  const f = await fixture(t, { chatFetch: async (path) => {
    if (path.startsWith("/api/related-chats")) {
      const parent = { id: "parent", cwd: "/work", name: "Stage Aura changes", status: "saved", canRead: true };
      const child = { id: "child", cwd: "/work", parentId: "parent", status: "ready" };
      return { ok: true, json: async () => ({ liveId: child.id, current: path.includes("?") ? parent : child,
        continuedFrom: [], continuedIn: [], forkParent: path.includes("?") ? undefined : parent }) };
    }
    if (path === "/api/session?id=parent") return { ok: true, json: async () => ({ messages: [target,
      { id: "later", role: "assistant", ...renderMarkdown("Later parent reply") },
    ] }) };
    return { ok: true, json: async () => ({ mode: "chat", protocol: 2, sessionName: "Fix Aura compile error", cursor: "followup", busy: false,
      messages: [target, followup], subchatOrigin: { replyId: "target", parentName: "Stage Aura changes" },
    }) };
  } });
  const divider = f.$("response").querySelector(".subchat-divider");
  assert.equal(divider.textContent, "Subchat starts here");
  assert.equal(divider.previousElementSibling.dataset.entryId, "target");
  assert.equal(divider.nextElementSibling.dataset.entryId, "followup");
  const subtitle = f.$("subchat-origin");
  const parentButton = f.$("subchat-parent");
  assert.equal(f.$("session-title-pill").nextElementSibling, subtitle);
  assert.equal(subtitle.hidden, false);
  assert.equal(subtitle.firstElementChild.textContent, "Branched from");
  assert.equal(f.$("subchat-parent-name").textContent, "Stage Aura changes");
  assert.equal(parentButton.querySelector('[aria-hidden="true"]').textContent, "↗");
  parentButton.click();
  await tick();
  assert.equal(subtitle.hidden, true);
  assert.equal(f.$("saved-title").textContent, "Stage Aura changes");
  assert.equal(f.window.document.activeElement.dataset.entryId, "target");
  assert.match(f.$("saved-response").textContent, /Later parent reply/);
  assert.equal(f.$("saved-response").querySelector(".reply-branch"), null);
  f.$("back-to-live").click();
  assert.equal(f.$("saved-conversation").hidden, true);
  assert.equal(subtitle.hidden, false);
  assert.equal(f.$("response").querySelector(".subchat-divider"), divider);
});

test("explorer opens a related saved transcript without losing the live draft", async (t) => {
  const calls = [];
  const longTitle = "Renovate updates for the important project with an extremely descriptive title";
  const f = await fixture(t, { chatFetch: async (path) => {
    calls.push(path);
    if (path.startsWith("/api/related-chats")) {
      const live = { id: "current", name: "Live chat", cwd: "/work/alpha", status: "ready", canClone: true };
      const saved = { id: "b", name: longTitle, cwd: "/work/beta", status: "saved", canRead: true };
      return { ok: true, json: async () => path.includes("?id=b")
        ? { liveId: live.id, current: saved, continuedFrom: [live], continuedIn: [] }
        : { liveId: live.id, current: live, continuedFrom: [], continuedIn: [saved] } };
    }
    if (path === "/api/session/resume?id=b") return { ok: true, json: async () => ({ command: "cd -- '/work/beta' && pi --session '/store/b.jsonl'" }) };
    if (path === "/api/session/clone") return { ok: true, json: async () => ({ ok: true }) };
    if (path === "/api/session?id=b") return { ok: true, json: async () => ({
      messages: [{ id: "r1", role: "assistant", markdown: "**Saved reply**", ...renderMarkdown("**Saved reply**") }],
    }) };
    assert.match(path, /^\/api\/response/);
    return { ok: true, json: async () => ({
      mode: "chat", protocol: 2, sessionName: "Live chat", cursor: path.includes("?") ? "u2" : "u1", busy: false,
      messages: [{ id: path.includes("?") ? "u2" : "u1", role: "user", text: path.includes("?") ? "New live message" : "Live message" }],
    }) };
  } });
  assert.equal(f.$("chat-tools").hidden, false);
  const css = await readFile(new URL("../web/style.css", import.meta.url), "utf8");
  assert.match(css, /\.chat-page #chat-tools\[hidden\],[^{]+\{\s*display:\s*none;\s*\}/);
  assert.match(css, /\.chat-page \{[^}]*\/ minmax\(0, 1fr\) var\(--explorer-width, 0px\)/);
  assert.match(css, /#chat-explorer:not\(\[hidden\]\) \{ grid-area: 1 \/ 2;/);
  assert.match(css, /#chat-explorer:not\(\[hidden\]\) \{ grid-area: 2 \/ 1; justify-self: end;/);
  const input = f.$("chat-input");
  input.value = "Unsent live draft";
  input.dispatchEvent(new f.window.Event("input"));
  assert.deepEqual(calls, ["/api/response"], "the catalog is not fetched until the explorer opens");
  const explorerToggle = f.$("explorer-toggle");
  assert.equal(explorerToggle.textContent.trim(), "");
  assert.equal(explorerToggle.getAttribute("aria-label"), "Toggle chat explorer");
  assert.equal(explorerToggle.title, "");
  assert.equal(explorerToggle.dataset.tooltip, "Toggle chat explorer (Ctrl+Shift+3)");
  assert.ok(explorerToggle.querySelector('svg[aria-hidden="true"] rect'));
  assert.equal(explorerToggle.getAttribute("aria-controls"), "chat-explorer");
  assert.equal(explorerToggle.querySelector("svg path").getAttribute("d"), "M15 4v16");
  explorerToggle.click();
  assert.equal(explorerToggle.getAttribute("aria-expanded"), "true");
  assert.equal(explorerToggle.getAttribute("aria-label"), "Toggle chat explorer");
  await tick();
  const list = f.$("session-list");
  const live = list.querySelector('[aria-current="true"]');
  assert.equal(live.querySelector(".session-name").textContent, "Live chat");
  assert.ok(live.querySelector('.session-indicator.ready[aria-label="Ready to chat"]'));
  const clone = live.querySelector(".session-clone");
  assert.equal(clone.textContent, "🧬");
  assert.equal(clone.getAttribute("aria-label"), "Clone chat session Live chat");
  clone.dispatchEvent(new f.window.MouseEvent("mouseenter"));
  assert.equal(f.window.document.getElementById("message-preview").textContent, "Clone chat session Live chat");
  clone.dispatchEvent(new f.window.MouseEvent("mouseleave"));
  clone.click();
  await tick();
  assert.ok(calls.includes("/api/session/clone"));
  assert.equal(live.querySelector(".session-copy"), null);

  const saved = list.querySelector("button.session-open");
  assert.equal(saved.textContent, longTitle);
  assert.ok(saved.closest(".session-row").querySelector('.session-indicator.saved[aria-label="Saved"]'));
  saved.dispatchEvent(new f.window.MouseEvent("mouseenter"));
  assert.equal(f.window.document.getElementById("message-preview").textContent, `Continued in: ${longTitle}`);
  saved.dispatchEvent(new f.window.MouseEvent("mouseleave"));
  const copied = [];
  const clipboard = { writeText: async (text) => copied.push(text) };
  Object.defineProperty(f.window.navigator, "clipboard", { value: clipboard });
  const copy = list.querySelector(".session-copy");
  assert.equal(copy.getAttribute("aria-label"), `Copy resume command for ${longTitle}`);
  copy.click();
  await tick();
  assert.deepEqual(copied, ["cd -- '/work/beta' && pi --session '/store/b.jsonl'"]);
  assert.equal(f.$("conversation").hidden, false, "copying does not open the saved session");
  clipboard.writeText = async () => { throw new Error("Clipboard unavailable"); };
  copy.click();
  await tick();
  assert.equal(f.$("resume-command-dialog").open, true);
  assert.equal(f.$("resume-command").value, copied[0]);
  f.$("close-resume-command").click();
  f.$("chat-tools-toggle").click();
  saved.click();
  await tick();
  assert.equal(f.window.document.title, longTitle);
  assert.match(f.$("saved-directory").textContent, /Read-only · \/work\/beta/);
  assert.equal(f.$("saved-response").querySelector(".markdown-body strong").textContent, "Saved reply");
  assert.equal(f.$("saved-response").querySelector("[data-response-id]"), null);
  clipboard.writeText = async (text) => copied.push(text);
  f.$("saved-response").querySelector('[aria-label="Copy response"]').click();
  await tick();
  assert.equal(copied.at(-1), "**Saved reply**");
  assert.equal(f.$("saved-status").textContent, "Response copied.");
  assert.equal(f.$("conversation").hidden, true);
  assert.equal(f.$("conversation-controls").hidden, true, "saved chats hide live helper controls");
  assert.equal(f.$("chat-tools").hidden, true);
  const heading = f.$("session-title-pill").parentElement;
  assert.equal(f.$("session-title-pill").hidden, false);
  assert.equal(heading.parentElement, f.window.document.querySelector("main"), "saved chat keeps its title above the transcript");
  assert.equal(f.$("saved-title").textContent, longTitle);
  assert.equal(f.$("saved-title").hidden, false);
  for (const id of ["session-title-text", "focus-terminal", "chat-tools-toggle"]) assert.equal(f.$(id).hidden, true);
  explorerToggle.click();
  assert.equal(f.$("chat-explorer").hidden, true);
  explorerToggle.click();
  assert.equal(f.$("chat-explorer").hidden, false);
  assert.equal(f.$("continue-chat").hidden, true, "resume the saved chat before continuing it");
  assert.equal(f.window.document.querySelector("main").classList.contains("chat-tools-collapsed"), true);
  assert.equal(f.$("chat-send").disabled, true);
  await f.poll();
  assert.equal(f.window.document.title, longTitle);
  assert.match(f.$("response").textContent, /New live message/);

  f.$("back-to-live").click();
  assert.equal(f.window.document.title, "Live chat · ✓ Ready");
  assert.equal(f.$("conversation").hidden, false);
  assert.equal(f.$("chat-tools").hidden, false);
  assert.equal(f.window.document.querySelector("main").classList.contains("chat-tools-collapsed"), true);
  assert.equal(f.$("saved-conversation").hidden, true);
  assert.equal(f.$("saved-title").hidden, true);
  assert.equal(f.$("conversation-controls").hidden, false, "live controls return to the message side of the composer divider");
  assert.equal(f.$("conversation-controls").contains(heading), true);
  for (const id of ["session-title-text", "focus-terminal", "chat-tools-toggle"]) assert.equal(f.$(id).hidden, false);
  assert.equal(input.value, "Unsent live draft");
  assert.equal(f.$("chat-send").disabled, false);
  assert.equal(calls.some((path) => path === "/api/chat"), false);
});

test("saved-chat launch leaves the live composer alone and refresh drops a deleted duplicate", async (t) => {
  const cwd = "/work/pi-chat";
  const name = "Live browser chat feature";
  const current = { id: "current", cwd, name, status: "ready" };
  const copy = { id: "copy", cwd, name, status: "saved", canRead: true };
  const peer = { id: "peer", cwd, name: "Other live chat", status: "working", canRead: true };
  let deleted = false;
  let listFailures = 0;
  const launches = [];
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path.startsWith("/api/related-chats")) {
      if (listFailures > 0) { listFailures--; throw new TypeError("Load failed"); }
      if (path.endsWith("?id=copy") && deleted) return { ok: false, status: 404, json: async () => ({ error: "This related chat is no longer available." }) };
      const viewed = path.endsWith("?id=copy") ? copy : path.endsWith("?id=peer") ? peer : current;
      return { ok: true, json: async () => ({ liveId: current.id, current: viewed, canOpen: true,
        continuedFrom: viewed === current ? [] : [current], continuedIn: viewed === current ? [copy, peer] : [] }) };
    }
    if (path.startsWith("/api/session?")) return { ok: true, json: async () => ({ messages: [] }) };
    if (path === "/api/session/open") {
      launches.push(body);
      return { ok: true, status: 202, json: async () => ({ ok: true }) };
    }
    assert.equal(path, "/api/response");
    return { ok: true, json: async () => ({ mode: "chat", protocol: 2, sessionName: name, cursor: null, busy: false, messages: [] }) };
  } });
  f.$("chat-input").value = "Keep this draft";
  f.$("explorer-toggle").click();
  await tick();
  const sessionButtons = () => [...f.$("session-list").querySelectorAll(".session-open")];
  sessionButtons().find((button) => button.textContent === peer.name).click();
  await tick();
  const resume = f.$("open-saved-chat");
  assert.equal(resume.textContent, "Open in another tab");
  assert.equal(resume.disabled, true);
  sessionButtons().find((button) => button.textContent === name).click();
  await tick();
  sessionButtons().find((button) => button.matches('button') && button.textContent === name).click();
  await tick();
  assert.equal(resume.textContent, "Resume in browser");
  assert.equal(resume.disabled, false);
  resume.click();
  assert.equal(resume.disabled, true);
  await tick();
  assert.deepEqual(launches, [{ id: "copy" }]);
  assert.match(f.$("status").textContent, /opening the chat in a new tab/);

  deleted = true;
  listFailures = 1;
  f.$("explorer-toggle").click();
  f.$("explorer-toggle").click();
  await tick();
  assert.equal(sessionButtons().length, 0);
  assert.match(f.$("saved-status").textContent, /saved chat was removed/);
  assert.match(f.$("explorer-status").textContent, /no longer available/);
  assert.equal(resume.hidden, true);
  f.$("back-to-live").click();
  assert.equal(f.$("chat-input").value, "Keep this draft");
});

test("both chat panels resize independently and restore their preferred widths", async (t) => {
  const chatFetch = async (path) => ({ ok: true, json: async () => path === "/api/response"
    ? { mode: "chat", protocol: 2, cursor: null, messages: [], busy: false }
    : { current: { id: "current", cwd: "/project" }, sessions: [] } });
  const f = await fixture(t, { chatFetch, setupWindow: (window) => { window.innerWidth = 1600; } });
  const { window, $ } = f;
  const left = $("chat-tools-resize");
  const right = $("chat-explorer-resize");
  const width = (panel) => window.document.body.style.getPropertyValue(`--${panel}-size`);
  const pointer = (handle, type, clientX, pointerId = 1) => {
    const event = new window.MouseEvent(type, { clientX, cancelable: true });
    Object.defineProperty(event, "pointerId", { value: pointerId });
    handle.dispatchEvent(event);
  };
  const drag = (handle, from, to) => {
    handle.setPointerCapture = (id) => assert.equal(id, 1);
    pointer(handle, "pointerdown", from);
    pointer(handle, "pointermove", 0, 2);
    pointer(handle, "pointermove", to);
    pointer(handle, "pointerup", to);
  };
  assert.equal($("chat-explorer").hidden, true);
  $("explorer-toggle").click();
  assert.equal($("chat-explorer").hidden, false);
  drag(left, 339, 419);
  assert.equal(width("chat-tools"), "420px");
  assert.equal(width("chat-explorer"), "280px");
  drag(right, 1321, 1121);
  assert.equal(width("chat-explorer"), "480px");
  assert.equal(right.getAttribute("aria-valuenow"), "480");
  right.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", cancelable: true }));
  assert.equal(width("chat-explorer"), "464px");
  $("chat-tools-toggle").click();
  $("chat-tools-toggle").click();
  assert.equal(width("chat-tools"), "420px");
  window.innerWidth = 800;
  window.dispatchEvent(new window.Event("resize"));
  assert.equal(width("chat-tools"), "240px");
  assert.equal(width("chat-explorer"), "240px");

  const restored = await fixture(t, { chatFetch, setupWindow(restoredWindow) {
    restoredWindow.innerWidth = 1600;
    for (const panel of ["chat-tools", "chat-explorer"]) {
      const key = `pi-chat:${panel}-width`;
      restoredWindow.localStorage.setItem(key, window.localStorage.getItem(key));
    }
  } });
  assert.equal(restored.$("chat-tools-resize").getAttribute("aria-valuenow"), "420");
  assert.equal(restored.$("chat-explorer-resize").getAttribute("aria-valuenow"), "464");
});

test("Markdown notes persist per chat, preview safely, and copy their source", async (t) => {
  const sessionId = "note-session";
  const notes = new Map([[sessionId, "# Saved snippet"]]);
  const fetchForSession = (id) => async (path, body) => {
    if (path === "/api/response") return { ok: true, json: async () => ({ mode: "chat", protocol: 2, sessionId: id, cursor: null, messages: [], busy: false }) };
    if (path === "/api/note") {
      if (body !== undefined) { notes.set(id, body.markdown); return { ok: true, json: async () => ({ ok: true }) }; }
      return { ok: true, json: async () => ({ markdown: notes.get(id) ?? "" }) };
    }
    if (path === "/api/markdown") return { ok: true, json: async () => renderMarkdown(body.markdown) };
    throw new Error(`Unexpected chat request: ${path}`);
  };
  const fetchChat = fetchForSession(sessionId);
  const f = await fixture(t, { chatFetch: fetchChat });
  await tick();
  const note = f.$("chat-note-input");
  assert.equal(f.$("chat-note").hidden, false);
  assert.equal(f.$("chat-note").parentElement, f.$("annotations-panel").parentElement);
  assert.notEqual(f.$("chat-note").parentElement, f.$("annotations-panel"));
  assert.equal(f.$("chat-note-preview-toggle").textContent.trim(), "");
  assert.equal(f.$("chat-note-copy").textContent.trim(), "");
  const panelToggle = f.$("chat-tools-toggle");
  assert.equal(panelToggle.getAttribute("aria-controls"), "chat-tools");
  assert.equal(panelToggle.querySelector("svg path").getAttribute("d"), "M9 4v16");
  assert.equal(panelToggle.getAttribute("aria-expanded"), "true");
  panelToggle.click();
  assert.equal(panelToggle.getAttribute("aria-expanded"), "false");
  assert.equal(panelToggle.getAttribute("aria-label"), "Expand notes and annotations");
  assert.equal(panelToggle.dataset.tooltip, "Expand notes and annotations (Ctrl+Shift+2)");
  assert.equal(f.window.document.querySelector("main").classList.contains("chat-tools-collapsed"), true);
  assert.equal(f.$("annotations-panel").hidden, false);
  assert.equal(note.value, "# Saved snippet", "collapsing preserves the note draft");
  panelToggle.click();
  assert.equal(f.window.document.querySelector("main").classList.contains("chat-tools-collapsed"), false);
  const expandNote = f.$("chat-note-expand");
  const noteBox = f.$(expandNote.getAttribute("aria-controls"));
  const preview = f.$("chat-note-preview");
  assert.ok(noteBox.contains(note) && noteBox.contains(preview));
  assert.equal(expandNote.closest(".chat-note-actions"), f.$("chat-note-preview-toggle").parentElement);
  expandNote.click();
  assert.equal(expandNote.getAttribute("aria-expanded"), "true");
  assert.equal(expandNote.getAttribute("aria-label"), "Collapse Markdown note");
  assert.equal(f.$("chat-note-dialog").open, true);
  assert.equal(f.$("chat-note").parentElement, f.$("chat-note-dialog"));
  expandNote.click();
  assert.equal(f.$("chat-note-dialog").open, false);
  assert.equal(f.$("chat-note").parentElement, f.$("chat-tools-content"));
  assert.equal(expandNote.getAttribute("aria-expanded"), "false");
  assert.equal(expandNote.getAttribute("aria-keyshortcuts"), "Control+Shift+X");
  assert.equal(expandNote.dataset.tooltip, "Expand Markdown note (Ctrl+Shift+X)");
  const toggleNoteByKey = (target, options) => target.dispatchEvent(new f.window.KeyboardEvent("keydown", {
    code: "KeyX", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true, ...options,
  }));
  panelToggle.click();
  assert.equal(toggleNoteByKey(f.$("chat-input")), false);
  assert.equal(f.$("chat-note-dialog").open, true, "shortcut works with the sidebar collapsed");
  assert.equal(expandNote.dataset.tooltip, "Collapse Markdown note (Ctrl+Shift+X)");
  assert.equal(toggleNoteByKey(note, { repeat: true }), false);
  assert.equal(f.$("chat-note-dialog").open, true, "holding the shortcut does not toggle again");
  f.$("image-preview").showModal();
  assert.equal(toggleNoteByKey(f.$("close-preview")), true);
  assert.equal(f.$("chat-note-dialog").open, true, "shortcut leaves the note open under another dialog");
  f.$("image-preview").close();
  assert.equal(toggleNoteByKey(note), false);
  assert.equal(f.$("chat-note-dialog").open, false);
  assert.equal(panelToggle.getAttribute("aria-expanded"), "false", "shortcut does not reopen the sidebar");
  panelToggle.click();
  const css = await readFile(new URL("../web/style.css", import.meta.url), "utf8");
  assert.match(css, /main\.chat-tools-collapsed #chat-tools\s*\{\s*display:\s*none;/);
  assert.match(css, /\.chat-page main \{[^}]*grid-template-columns: \[tools\][^;]+\[rail\][^;]+\[transcript\]/);
  assert.match(css, /\.chat-page #chat-tools \{[^}]*grid-area: 1 \/ tools \/ -1 \/ rail;/);
  assert.match(css, /\.chat-page #chat-tools \{ grid-area: 5 \/ 1 \/ auto \/ -1;/);
  assert.match(css, /#chat-note-dialog \{[^}]*width: 80vw; height: 80dvh/);
  assert.match(css, /#chat-tools-content \{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  assert.equal(note.value, "# Saved snippet");
  const longLine = "wide code ".repeat(200).trimEnd();
  note.value = `# Reusable\n\n**Prompt text** <script>bad()</script>\n\n\`\`\`\n${longLine}\n\`\`\`\n\n${"More text.\n\n".repeat(80)}End of note.`;
  note.dispatchEvent(new f.window.Event("input"));
  note.dispatchEvent(new f.window.Event("blur"));
  await tick();
  assert.equal(notes.get(sessionId), note.value);
  f.$("chat-note-preview-toggle").click();
  await tick();
  assert.equal(note.hidden, true);
  assert.ok(preview.matches(".markdown-body"));
  assert.ok(preview.querySelector("h1"));
  assert.equal(preview.querySelector("script"), null);
  assert.equal(preview.querySelector("pre code").textContent.trimEnd(), longLine);
  assert.equal(expandNote.hidden, false);
  toggleNoteByKey(f.$("chat-input"));
  assert.equal(f.$("chat-note-dialog").open, true);
  assert.equal(preview.hidden, false, "expansion retains preview mode");
  assert.equal(preview.lastElementChild.textContent, "End of note.");
  toggleNoteByKey(preview);
  assert.equal(f.$("chat-note-dialog").open, false);
  assert.equal(preview.hidden, false, "collapsing retains preview mode");
  f.$("chat-note-preview-toggle").click();
  assert.equal(note.hidden, false);
  const copied = [];
  Object.defineProperty(f.window.navigator, "clipboard", { value: { writeText: async (text) => copied.push(text) } });
  f.$("chat-note-copy").click();
  await tick();
  assert.deepEqual(copied, [note.value]);

  const reopened = await fixture(t, { chatFetch: fetchChat });
  await tick();
  assert.equal(reopened.$("chat-note-input").value, note.value);
  assert.equal(reopened.$("chat-input").value, "", "the note is separate from the message draft");
  const isolated = await fixture(t, { chatFetch: fetchForSession("another-session") });
  await tick();
  assert.equal(isolated.$("chat-note-input").value, "", "notes are scoped to their Pi session ID");
});

test("Markdown notes paste images and pick files, then reopen with saved attachments", async (t) => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGIGAAAOAAfXb+R4AAAAAElFTkSuQmCC";
  const firstSave = Promise.withResolvers();
  let attachments = [];
  let rejectRemoval = true;
  const chatFetch = async (path, body) => {
    const json = (data, ok = true) => ({ ok, json: async () => data });
    if (path === "/api/response") return json({ mode: "chat", protocol: 2, sessionId: "note-session", cursor: null, messages: [] });
    if (path === "/api/note" && !body) return json({ markdown: "Notes", attachments });
    if (path === "/api/note/attachments") {
      if (attachments.length === 0) await firstSave.promise;
      if (body.attachments.length < attachments.length && rejectRemoval) return json({ error: "Could not remove file." }, false);
      attachments = body.attachments;
      return json({ ok: true });
    }
    assert.fail(`Unexpected chat request: ${path}`);
  };
  const f = await fixture(t, { chatFetch });
  await tick();
  const { window: w, $ } = f;
  const input = $("chat-note-input");
  const file = $("chat-note-file");
  const list = $("chat-note-attachments");
  const waitForCount = (count) => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { observer.disconnect(); reject(new Error(`Expected ${count} note attachments`)); }, 1000);
    const observer = new w.MutationObserver(() => {
      if (list.children.length !== count) return;
      clearTimeout(timeout);
      observer.disconnect();
      resolve();
    });
    observer.observe(list, { childList: true });
  });
  const textPaste = new w.Event("paste", { cancelable: true });
  input.dispatchEvent(textPaste);
  assert.equal(textPaste.defaultPrevented, false);
  const pasted = waitForCount(1);
  const imagePaste = new w.Event("paste", { cancelable: true });
  Object.defineProperty(imagePaste, "clipboardData", { value: { files: [new w.File([Buffer.from(png, "base64")], "screenshot.png", { type: "image/png" })] } });
  input.dispatchEvent(imagePaste);
  assert.equal(imagePaste.defaultPrevented, true);
  assert.equal($("chat-note-attach").disabled, true);
  const unload = new w.Event("beforeunload", { cancelable: true });
  w.dispatchEvent(unload);
  assert.equal(unload.defaultPrevented, true);
  firstSave.resolve();
  await pasted;
  $("chat-note-expand").click();
  list.querySelector('[aria-label="Preview screenshot.png"]').click();
  assert.equal($("image-preview").open, true);
  assert.equal($("preview-image").src, `data:image/png;base64,${png}`);
  $("close-preview").click();
  assert.equal($("chat-note-dialog").open, true);

  let pickerOpens = 0;
  file.addEventListener("click", (event) => { pickerOpens++; event.preventDefault(); });
  $("chat-note-attach").click();
  assert.equal(pickerOpens, 1);
  const picked = waitForCount(2);
  Object.defineProperty(file, "files", { value: [new w.File(["code"], "Example.java")] });
  file.dispatchEvent(new w.Event("change"));
  await picked;
  assert.equal(input.value, "Notes");
  assert.equal($("chat-attachments").hidden, true);
  assert.equal($("chat-send").disabled, true);
  const settled = new w.Event("beforeunload", { cancelable: true });
  w.dispatchEvent(settled);
  assert.equal(settled.defaultPrevented, false);

  const reopened = await fixture(t, { chatFetch });
  await tick();
  const saved = reopened.$("chat-note-attachments");
  const download = saved.querySelector('[aria-label="Download Example.java"]');
  assert.equal(download.download, "Example.java");
  assert.equal(download.href, "data:application/octet-stream;base64,Y29kZQ==");
  assert.equal(saved.children.length, 2);
  const remove = saved.querySelector('[aria-label="Remove screenshot.png"]');
  remove.click();
  await tick();
  assert.equal(saved.children.length, 2, "a failed save leaves the attachment intact");
  assert.match(reopened.$("chat-note-attachments-status").textContent, /Could not remove/);
  rejectRemoval = false;
  remove.click();
  await tick();
  assert.equal(saved.querySelector("img"), null);
  assert.deepEqual(attachments.map(({ name }) => name), ["Example.java"]);
  const trash = saved.querySelector('[aria-label="Remove Example.java"]');
  assert.ok(trash.querySelector('svg[aria-hidden="true"]'));
  assert.equal(trash.textContent.trim(), "");
  trash.click();
  await tick();
  assert.equal(saved.hidden, true);
  assert.deepEqual(attachments, []);
});

test("Markdown note autosave coalesces edits and serializes writes; close includes the current draft", async (t) => {
  const firstSave = Promise.withResolvers();
  const saves = [];
  const closes = [];
  const f = await fixture(t, { chatFetch: async (path, body, { keepalive }) => {
    const json = (data) => ({ ok: true, json: async () => data });
    if (path === "/api/response") return json({ mode: "chat", protocol: 2, sessionId: "session-1", cursor: null, messages: [] });
    if (path === "/api/note") {
      if (!body) return json({ markdown: "Saved" });
      saves.push(body.markdown);
      if (saves.length === 1) await firstSave.promise;
    } else if (path === "/api/close") closes.push({ body, keepalive });
    else assert.fail(`Unexpected path: ${path}`);
    return json({ ok: true });
  } });
  await tick();
  const note = f.$("chat-note-input");
  const edit = (markdown) => {
    note.value = markdown;
    note.dispatchEvent(new f.window.Event("input"));
  };
  edit("First keystroke");
  edit("First draft");
  f.autosave();
  await tick();
  assert.deepEqual(saves, ["First draft"]);
  edit("Second draft");
  f.autosave();
  await tick();
  assert.deepEqual(saves, ["First draft"], "wait for the preceding write");
  firstSave.resolve();
  await tick();
  assert.deepEqual(saves, ["First draft", "Second draft"]);

  edit("Draft not yet autosaved");
  f.window.dispatchEvent(new f.window.Event("pagehide"));
  assert.deepEqual(closes, [{ body: { markdown: "Draft not yet autosaved" }, keepalive: true }]);
});

test("chat stays usable and leaves saved notes untouched if an older listener cannot serve the notes module", async (t) => {
  const posts = [];
  const f = await fixture(t, {
    loadNotes: async () => { throw new TypeError("Failed to fetch dynamically imported module"); },
    chatFetch: async (path, body) => {
      if (path === "/api/response") return { ok: true, json: async () => ({ mode: "chat", protocol: 2, sessionId: "session-1", cursor: null, messages: [] }) };
      posts.push({ path, body });
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  assert.equal(f.$("chat-form").hidden, false);
  assert.equal(f.$("chat-note-box").hidden, true);
  assert.match(f.$("chat-note-status").textContent, /\/reload/);
  const composer = f.$("chat-input");
  composer.value = "Message still works";
  composer.dispatchEvent(new f.window.Event("input"));
  f.$("chat-send").click();
  await tick();
  f.window.dispatchEvent(new f.window.Event("pagehide"));
  assert.deepEqual(posts.map(({ path }) => path), ["/api/chat", "/api/close"]);
  assert.equal(posts[0].body.text, "Message still works");
  assert.deepEqual(posts[1].body, {});
});

test("chat composer works from an empty session and clears only its own draft", async (t) => {
  const posts = [];
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path !== "/api/response") posts.push(body);
    return { ok: true, json: async () => body ? { ok: true } : { mode: "chat", protocol: 2, cursor: null, messages: [], busy: false } };
  } });
  assert.equal(f.$("chat-form").hidden, false);
  assert.equal(f.$("chat-form").querySelector('label[for="chat-input"]'), null);
  assert.equal(f.$("chat-input").getAttribute("aria-label"), "Message");
  const attach = f.$("chat-attach");
  assert.equal(attach.getAttribute("aria-label"), "Attach files");
  assert.ok(attach.querySelector('svg[aria-hidden="true"] path'));
  assert.equal(attach.querySelector("svg rect"), null, "attachment control uses a paperclip, not a clipboard");
  let pickerOpens = 0;
  f.$("chat-file").addEventListener("click", (event) => {
    pickerOpens++;
    event.preventDefault();
  });
  attach.click();
  assert.equal(pickerOpens, 1);
  assert.ok(f.$("chat-send").closest(".chat-composer").contains(f.$("chat-input")));
  assert.equal(f.$("chat-send").getAttribute("aria-label"), "Send message");
  assert.equal(f.$("chat-send").textContent, "💬");
  assert.equal(f.$("save-annotation").querySelector("svg path").getAttribute("d"), "m5 12 4 4L19 6");
  assert.equal(f.$("chat-send").disabled, true);
  const input = f.$("chat-input");
  input.value = "Hello from the browser";
  input.dispatchEvent(new f.window.Event("input"));
  const expand = f.$("chat-expand");
  assert.equal(expand.getAttribute("aria-controls"), input.id);
  assert.equal(expand.getAttribute("aria-expanded"), "false");
  expand.click();
  assert.equal(expand.getAttribute("aria-expanded"), "true");
  assert.equal(expand.getAttribute("aria-label"), "Collapse message composer");
  expand.click();
  assert.equal(expand.getAttribute("aria-expanded"), "false");
  assert.equal(input.value, "Hello from the browser");
  assert.equal(posts.length, 0);
  assert.equal(f.$("chat-send").disabled, false);
  for (const modifiers of [{ shiftKey: true }, { isComposing: true }]) {
    assert.equal(input.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: "Enter", cancelable: true, ...modifiers })), true);
    assert.equal(posts.length, 0);
  }
  assert.equal(input.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: "Enter", cancelable: true })), false);
  await tick();
  assert.equal(posts[0].text, "Hello from the browser");
  assert.equal(f.$("chat-input").value, "");
});

test("the composer stops its active reply and restores text and attachments before resending", async (t) => {
  const calls = [];
  const json = (data) => ({ ok: true, json: async () => data });
  let busy = false;
  let stoppableRequestId;
  let completeStop;
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path.startsWith("/api/response")) return json({ mode: "chat", protocol: 2, cursor: null, messages: [], busy, stoppableRequestId });
    assert.ok(["/api/chat", "/api/chat/stop"].includes(path), path);
    calls.push({ path, body });
    if (path === "/api/chat/stop") return new Promise((resolve) => {
      completeStop = () => { stoppableRequestId = undefined; resolve(json({ ok: true })); };
    });
    busy = true;
    stoppableRequestId = body.requestId;
    return json({ ok: true, stoppableRequestId });
  } });
  const { window, $ } = f;
  const input = $("chat-input");
  const action = $("chat-send");
  const original = "  First draft\nwith a file.  ";
  const enter = () => input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
  const list = $("chat-attachments");
  const attached = new Promise((resolve) => {
    const observer = new window.MutationObserver(() => {
      if (list.children.length) { observer.disconnect(); resolve(); }
    });
    observer.observe(list, { childList: true });
  });
  const paste = new window.Event("paste", { cancelable: true });
  Object.defineProperty(paste, "clipboardData", { value: { files: [new window.File(["note"], "note.txt")] } });
  input.dispatchEvent(paste);
  await attached;
  input.value = original;
  input.dispatchEvent(new window.Event("input"));
  action.click();
  await tick();
  const first = calls[0].body;
  assert.equal(first.text, original.trim());
  assert.equal(action.textContent, "✍️");
  assert.equal(action.type, "button");
  action.focus();
  assert.equal(window.document.querySelector('[role="tooltip"]').textContent, "Stop and edit");
  assert.equal(input.readOnly, true);
  enter();
  assert.equal(calls.length, 1, "Enter in the composer is not a stop shortcut");
  action.click();
  assert.equal(action.disabled, true);
  assert.equal(input.value, "", "the draft isn't restored until Pi acknowledges the stop");
  assert.deepEqual(calls[1], { path: "/api/chat/stop", body: { requestId: first.requestId } });
  completeStop();
  await tick();
  assert.equal(calls.length, 2, "restoring a draft never submits it");
  assert.equal(input.value, original);
  assert.equal(window.document.activeElement, input);
  assert.equal(input.selectionStart, original.length);
  assert.ok(list.querySelector('[aria-label="Remove note.txt"]'));
  assert.equal(action.textContent, "💬");
  assert.equal(action.disabled, true, "wait for the idle poll before resending");
  assert.equal(input.readOnly, false);

  busy = false;
  await f.poll();
  input.value = "Revised draft";
  enter();
  await tick();
  assert.equal(calls[2].body.text, "Revised draft");
  assert.deepEqual(calls[2].body.attachments, first.attachments);
  assert.notEqual(calls[2].body.requestId, first.requestId);
  busy = false;
  stoppableRequestId = undefined;
  await f.poll();
  assert.equal(action.textContent, "💬");
  assert.equal(input.value, "", "a normally completed reply does not restore its draft");
});

test("queued annotation questions render Markdown without changing their quote or source", async (t) => {
  const quote = "<b>Passage</b>";
  const question = "Why `Downloads`?\n\n- **First**\n- Second\n\n<script>bad()</script>";
  const fallback = "`Still editable`";
  const sent = [];
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/response") return { ok: true, json: async () => ({
      mode: "chat", protocol: 2, cursor: "a1", busy: false,
      messages: [{ id: "a1", role: "assistant", ...renderMarkdown(`**${quote}**`) }],
    }) };
    if (path === "/api/markdown") return body.markdown === fallback
      ? { ok: false, status: 503, json: async () => ({ error: "Unavailable" }) }
      : { ok: true, json: async () => renderMarkdown(body.markdown) };
    assert.equal(path, "/api/chat");
    sent.push(body.annotations[0]);
    return { ok: true, json: async () => ({ ok: true }) };
  } });
  const list = f.$("annotations");
  const preview = () => list.querySelector(".annotation-comment");
  f.select(0, quote.length, f.$("response").querySelector("[data-response-id]"));
  f.$("annotate-selection").click();
  assert.equal(f.$("selected-quote").querySelector("strong").textContent, quote);
  f.add(question);
  await tick();
  assert.equal(list.querySelector("blockquote.markdown-body strong").textContent, quote);
  assert.equal(list.querySelector("blockquote b"), null);
  assert.ok(preview().matches(".markdown-body"));
  assert.equal(preview().querySelector("code").textContent, "Downloads");
  assert.equal(preview().querySelector("li strong").textContent, "First");
  assert.match(preview().textContent, /<script>bad\(\)<\/script>/);
  assert.equal(preview().querySelector("script"), null);
  assert.equal(sent.length, 0);
  list.querySelector('[aria-label="Edit annotation"]').click();
  assert.equal(f.$("comment").value, question);
  assert.equal(f.$("selected-quote").querySelector("strong").textContent, quote);
  f.add(fallback);
  await tick();
  assert.equal(preview().textContent, fallback, "a render failure leaves the source readable");
  f.$("send").click();
  await tick();
  assert.deepEqual(sent, [{ responseId: "a1", start: 0, end: quote.length, quote, comment: fallback }]);
  assert.equal(list.children.length, 0);
});

test("Ctrl/Cmd+Enter sends the annotation batch, saving an open annotation first", async (t) => {
  const posts = [];
  const reply = { id: "a1", role: "assistant", ...renderMarkdown("Some answer.") };
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/markdown") return { ok: true, json: async () => renderMarkdown(body.markdown) };
    if (body) posts.push(body);
    return { ok: true, json: async () => body ? { ok: true } : {
      mode: "chat", protocol: 2, cursor: reply.id, messages: path.includes("?") ? [] : [reply], busy: false,
    } };
  } });
  const w = f.window;
  const press = (target, modifiers) => target.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...modifiers }));
  assert.equal(f.$("send").getAttribute("aria-keyshortcuts"), "Control+Enter Meta+Enter");
  assert.equal(press(w.document.body, { ctrlKey: true }), true, "nothing to send");
  f.select(0, 4, f.$("response").querySelector('[data-response-id="a1"]'));
  f.$("annotate-selection").click();
  f.$("comment").value = "Line one";
  assert.equal(press(f.$("comment"), { shiftKey: true, ctrlKey: true }), true, "Shift stays a newline");
  assert.equal(press(f.$("comment"), { ctrlKey: true, repeat: true }), true);
  await tick();
  assert.equal(posts.length, 0, "a held key does not send");
  f.$("comment").value = "Line one";
  press(f.$("comment"), { ctrlKey: true });
  await tick();
  assert.equal(f.$("comment-dialog").open, false);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].annotations[0].comment, "Line one");
  assert.equal(f.$("annotations").children.length, 0);
  await f.poll();
  f.select(0, 4, f.$("response").querySelector('[data-response-id="a1"]'));
  f.$("annotate-selection").click();
  f.add("Second");
  const input = f.$("chat-input");
  assert.equal(press(input, { metaKey: true }), true, "text fields keep their own behavior");
  assert.equal(posts.length, 1);
  assert.equal(press(w.document.body, { metaKey: true }), false);
  await tick();
  assert.equal(posts.length, 2);
  assert.equal(posts[1].annotations[0].comment, "Second");
});

test("sending either draft leaves the other one unsent", async (t) => {
  const posts = [];
  const reply = { id: "a1", role: "assistant", ...renderMarkdown("Some answer.") };
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/markdown") return { ok: true, json: async () => renderMarkdown(body.markdown) };
    if (body) posts.push(body);
    return { ok: true, json: async () => body ? { ok: true } : {
      mode: "chat", protocol: 2, cursor: reply.id, messages: path.includes("?") ? [] : [reply], busy: false,
    } };
  } });
  const input = f.$("chat-input");
  const write = (text) => { input.value = text; input.dispatchEvent(new f.window.Event("input")); };
  write("Ordinary message");
  f.select(0, 4, f.$("response").querySelector('[data-response-id="a1"]'));
  f.$("annotate-selection").click();
  f.add("Question about the quote");
  f.$("chat-send").click();
  await tick();
  assert.deepEqual(posts.map(({ text, annotations }) => [text, annotations]), [["Ordinary message", undefined]]);
  assert.equal(f.$("annotations").children.length, 1);
  await f.poll();
  write("Unsent follow-up");
  f.$("send").click();
  await tick();
  assert.equal(posts.length, 2);
  assert.equal(posts[1].text, undefined);
  assert.equal(posts[1].annotations[0].comment, "Question about the quote");
  assert.equal(input.value, "Unsent follow-up");
});

test("leaving a chat page aborts its presence socket and sends one authenticated note flush", async (t) => {
  const calls = [];
  let connection;
  const f = await fixture(t, { onConnection: (request) => { connection = request; }, chatFetch: async (path, body, { method, keepalive }) => {
    calls.push({ path, body, method, keepalive });
    return { ok: true, json: async () => ({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: false }) };
  } });
  assert.ok(connection);
  assert.equal(connection.signal.aborted, false);
  f.window.dispatchEvent(new f.window.Event("pagehide"));
  f.window.dispatchEvent(new f.window.Event("pagehide"));
  await tick();
  assert.equal(connection.signal.aborted, true);
  assert.deepEqual(calls.slice(1), [{ path: "/api/close", body: {}, method: "POST", keepalive: true }]);
});

async function pasteImage({ window, $ }, image) {
  const editor = $("chat-inline");
  const target = editor.hidden ? $("chat-input") : editor;
  const paste = new window.Event("paste", { cancelable: true });
  Object.defineProperty(paste, "clipboardData", { value: { files: [image] } });
  target.dispatchEvent(paste);
  assert.equal(paste.defaultPrevented, true);
  for (let i = 0; $("chat-attach").disabled && i < 50; i++) await tick();
  assert.equal($("chat-attachment-error").textContent, "");
  assert.equal(editor.hidden, false);
  assert.equal($("chat-input").hidden, true);
  return editor;
}

test("pasted images replace the selection inline and only message text and files are sent", async (t) => {
  const f = await skillUiFixture(t);
  const { $, window, posts } = f;
  const input = $("chat-input");
  input.value = "Before replace\nafter";
  input.setSelectionRange(7, 14);
  const image = (name) => new window.File([name], name, { type: "image/png" });
  const editor = await pasteImage(f, image("one.png"));
  const chip = editor.querySelector(".chat-image-chip");
  assert.equal(chip.previousSibling.data, "Before ");
  assert.equal(chip.nextSibling.data, "\nafter");
  assert.equal(chip.getAttribute("contenteditable"), "false");
  assert.equal(chip.querySelector(".chip-preview").textContent, "Pasted Image");
  assert.equal($("chat-expand").getAttribute("aria-controls"), editor.id);
  assert.equal($("chat-attachments").hidden, true);
  window.prompt = () => "Example.png";
  chip.querySelector(".chip-rename").click();
  assert.equal(chip.querySelector(".chip-preview").textContent, "Example.png");
  await pasteImage(f, image("two.png"));
  assert.equal(chip.nextSibling.querySelector("img").src, `data:image/png;base64,${Buffer.from("two.png").toString("base64")}`);
  const key = (key, options) => editor.dispatchEvent(new window.KeyboardEvent("keydown", { key, cancelable: true, ...options }));
  assert.equal(key("Backspace"), false);
  assert.equal(editor.querySelectorAll(".chat-image-chip").length, 1);
  assert.equal(key("Enter", { shiftKey: true }), true);
  editor.append(" more");
  editor.dispatchEvent(new window.Event("input"));
  assert.equal(key("Enter"), false);
  await tick();
  assert.equal(posts[0].body.text, "Before \nafter more");
  assert.deepEqual(posts[0].body.attachments, [{ name: "Example.png", mimeType: "image/png", data: Buffer.from("one.png").toString("base64") }]);
  assert.equal(input.hidden, false);
  assert.equal(input.value, "");
  assert.equal(editor.childNodes.length, 0);
});

test("stop and edit restores inline chips between lines, including their controls", async (t) => {
  let requestId;
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/chat") {
      assert.equal(body.text, "First\nSecond");
      requestId = body.requestId;
    }
    if (path === "/api/chat/stop") requestId = undefined;
    return { ok: true, json: async () => ({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: !!requestId, stoppableRequestId: requestId }) };
  } });
  const { $, window } = f;
  $("chat-input").value = "First";
  const editor = await pasteImage(f, new window.File([logo], "image.png", { type: "image/png" }));
  const line = window.document.createElement("div");
  line.textContent = "Second";
  editor.append(line);
  editor.dispatchEvent(new window.Event("input"));
  $("chat-send").click();
  await tick();
  assert.equal(editor.hidden, true);
  assert.equal($("chat-send").type, "button");
  $("chat-send").click();
  await tick();
  assert.equal(editor.hidden, false);
  assert.equal($("chat-attachments").hidden, true);
  assert.equal(editor.querySelector(".chat-image-chip").previousSibling.data, "First");
  editor.querySelector(".chip-remove").click();
  assert.equal($("chat-input").value, "First\nSecond");
  assert.equal($("chat-input").hidden, false);
});

test("removing the last pasted image restores the textarea, caret and text-only draft", async (t) => {
  const f = await skillUiFixture(t);
  const { $, window } = f;
  const input = $("chat-input");
  input.value = "ab";
  input.setSelectionRange(1, 1);
  const editor = await pasteImage(f, new window.File([logo], "picture.png", { type: "image/png" }));
  editor.querySelector(".chip-remove").click();
  assert.equal(editor.hidden, true);
  assert.equal(window.document.activeElement, input);
  assert.equal(input.selectionStart, 1);
  assert.equal(input.value, "ab");
  $("chat-send").click();
  await tick();
  assert.equal(f.posts[0].body.attachments, undefined);
});

test("browser chat previews pasted SVGs as PNG and retains mixed attachments on send failure", async (t) => {
  const posts = [];
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/response") return { ok: true, json: async () => ({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: false }) };
    posts.push(body);
    const ok = posts.length > 1;
    return { ok, json: async () => ok ? { ok: true } : { error: "Pi is busy" } };
  } });
  const w = f.window;
  const input = f.$("chat-input");
  const file = f.$("chat-file");
  const list = f.$("chat-attachments");
  const filenames = () => Array.from(list.querySelectorAll("span"), (span) => span.textContent);
  function waitForFileCount(count) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { observer.disconnect(); reject(new Error(`Expected ${count} attached files`)); }, 1000);
      const observer = new w.MutationObserver(() => {
        if (list.children.length === count) {
          clearTimeout(timeout);
          observer.disconnect();
          resolve();
        }
      });
      observer.observe(list, { childList: true });
    });
  }
  assert.equal(file.multiple, true);
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGIGAAAOAAfXb+R4AAAAAElFTkSuQmCC";
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4096" height="2048"/>';
  w.Image = class {
    naturalWidth = 4096;
    naturalHeight = 2048;
    async decode() {
      assert.equal(this.src, `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`);
    }
  };
  w.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {} });
  const src = `data:image/png;base64,${png}`;
  w.HTMLCanvasElement.prototype.toDataURL = function (type) {
    assert.equal(type, "image/png");
    assert.deepEqual([this.width, this.height], [2048, 1024]);
    return src;
  };
  const editor = await pasteImage(f, new w.File([svg], "diagram.SVG"));
  assert.equal(list.hidden, true);
  assert.deepEqual(filenames(), []);
  const preview = editor.querySelector('[aria-label="Preview diagram.SVG"]');
  assert.equal(preview.querySelector("img").src, src);
  preview.click();
  assert.equal(f.$("image-preview").open, true);
  assert.equal(f.$("preview-image").src, src);
  const closePreview = f.$("close-preview");
  assert.equal(closePreview.parentElement, f.$("preview-title").parentElement);
  assert.equal(closePreview.getAttribute("aria-label"), "Close image preview");
  assert.ok(closePreview.querySelector('svg[aria-hidden="true"]'));
  assert.equal(f.$("image-preview").querySelectorAll("button").length, 1);
  closePreview.click();
  assert.equal(f.$("image-preview").open, false);
  assert.equal(f.$("preview-image").hasAttribute("src"), false);
  const picked = waitForFileCount(3);
  Object.defineProperty(file, "files", { value: [
    new w.File(["picked"], "picked.png", { type: "image/png" }),
    new w.File(["draft"], "draft.txt"),
    new w.File(["code"], "Example.java"),
  ] });
  file.dispatchEvent(new w.Event("change"));
  await picked;
  assert.deepEqual(filenames(), ["picked.png", "draft.txt", "Example.java"]);
  const removeFile = list.querySelector('.file-attachment [aria-label="Remove draft.txt"]');
  assert.equal(removeFile.textContent, "×");
  removeFile.click();
  assert.deepEqual(filenames(), ["picked.png", "Example.java"]);
  const removeImage = list.querySelector('[aria-label="Remove picked.png"]');
  assert.equal(removeImage.textContent, "×");
  removeImage.click();
  assert.equal(f.$("image-preview").open, false);
  assert.deepEqual(filenames(), ["Example.java"]);
  assert.equal(list.querySelectorAll("img").length, 0);
  assert.ok(editor.contains(preview));
  assert.equal(posts.length, 0);
  assert.equal(f.$("chat-send").disabled, false);
  f.$("chat-send").click();
  await tick();
  assert.match(f.$("status").textContent, /Pi is busy/);
  assert.deepEqual(filenames(), ["Example.java"]);
  assert.ok(editor.contains(preview));
  f.$("chat-send").click();
  await tick();
  assert.equal(posts[0].text, "", "attachment-only sends are allowed");
  assert.deepEqual(posts[0].attachments, [
    { name: "diagram.SVG", mimeType: "image/png", data: png },
    { name: "Example.java", mimeType: "", data: "Y29kZQ==" },
  ]);
  assert.deepEqual(posts[0], posts[1]);
  assert.equal(list.hidden, true);
  assert.equal(editor.hidden, true);
  assert.equal(input.hidden, false);
});

test("dropping a log on the composer keeps the draft and waits for Send", async (t) => {
  const posts = [];
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/response") return { ok: true, json: async () => ({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: false }) };
    posts.push(body);
    return { ok: true, json: async () => ({ ok: true }) };
  } });
  const w = f.window;
  const input = f.$("chat-input");
  const list = f.$("chat-attachments");
  input.value = "Find the first failure";
  input.setSelectionRange(8, 8);
  const attachmentsReady = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { observer.disconnect(); reject(new Error("Dropped file was not attached")); }, 1000);
    const observer = new w.MutationObserver(() => {
      if (!list.children.length) return;
      clearTimeout(timeout);
      observer.disconnect();
      resolve();
    });
    observer.observe(list, { childList: true });
  });
  const log = "a".repeat(513 * 1024);
  const dispatchDrag = (type, dataTransfer) => {
    const event = new w.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    input.dispatchEvent(event);
    return event;
  };
  assert.equal(dispatchDrag("dragover", { types: ["text/plain"] }).defaultPrevented, false);
  const dragOver = { types: ["Files"], files: [] };
  assert.equal(dispatchDrag("dragover", dragOver).defaultPrevented, true);
  assert.equal(dragOver.dropEffect, "copy");
  assert.equal(dispatchDrag("drop", { types: ["Files"], files: [new w.File([log], "consoleText")] }).defaultPrevented, true);
  await attachmentsReady;
  assert.match(list.textContent, /consoleText/);
  assert.equal(input.value, "Find the first failure");
  assert.equal(w.document.activeElement, input);
  assert.equal(input.selectionStart, 8);
  assert.equal(posts.length, 0);
  input.value += " and summarize it";
  input.dispatchEvent(new w.Event("input"));
  f.$("chat-send").click();
  await tick();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].text, "Find the first failure and summarize it");
  assert.deepEqual(posts[0].attachments, [{ name: "consoleText", mimeType: "", data: Buffer.from(log).toString("base64") }]);
});

test("rejected composer drops explain the problem without changing the draft", async (t) => {
  const f = await fixture(t, { chatFetch: async (path) => {
    assert.equal(path, "/api/response");
    return { ok: true, json: async () => ({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: false }) };
  } });
  const w = f.window;
  const input = f.$("chat-input");
  const alert = f.$("chat-attachment-error");
  const list = f.$("chat-attachments");
  input.value = "Edit the original SVG";
  assert.equal(alert.getAttribute("role"), "alert");
  assert.ok(f.$("chat-form").contains(alert));

  function drop(files) {
    const event = new w.Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files } });
    input.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
  }

  drop([]);
  assert.match(alert.textContent, /No file was available from the drop/);
  drop([new w.File([new Uint8Array(5 * 1024 * 1024 + 1)], "components.svg", { type: "image/svg+xml" })]);
  await tick();
  assert.match(alert.textContent, /components\.svg exceeds the 5 MiB per-file limit/);
  assert.match(alert.textContent, /paste its full path/);
  assert.equal(input.value, "Edit the original SVG");
  assert.equal(list.hidden, true);
  assert.equal(f.$("chat-send").disabled, false);

  const attachmentReady = new Promise((resolve, reject) => {
    const observer = new w.MutationObserver(() => {
      if (!list.children.length) return;
      clearTimeout(timeout);
      observer.disconnect();
      resolve();
    });
    const timeout = setTimeout(() => {
      observer.disconnect();
      reject(new Error("Dropped reference was not attached"));
    }, 1000);
    observer.observe(list, { childList: true });
  });
  drop([new w.File(["notes"], "reference.txt")]);
  assert.equal(alert.textContent, "");
  await attachmentReady;
  assert.match(list.textContent, /reference\.txt/);
});

test("live annotations can paste and pick images, edit them, and retry without touching the composer", async (t) => {
  const posts = [];
  const f = await fixture(t, { chatFetch: async (path, body) => {
    if (path === "/api/response") return { ok: true, json: async () => ({
      mode: "chat", protocol: 2, annotationImages: true, cursor: "a1", busy: false,
      messages: [{ id: "a1", role: "assistant", ...renderMarkdown("Choose a **passage**.") }],
    }) };
    if (path === "/api/markdown") return { ok: true, json: async () => renderMarkdown(body.markdown) };
    assert.equal(path, "/api/chat");
    posts.push(body);
    return { ok: posts.length > 1, json: async () => posts.length > 1 ? { ok: true } : { error: "Pi is busy" } };
  } });
  const w = f.window;
  const list = f.$("comment-attachments");
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGIGAAAOAAfXb+R4AAAAAElFTkSuQmCC";
  const picture = (name) => new w.File([Buffer.from(png, "base64")], name, { type: "image/png" });
  const waitForCount = (count) => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { observer.disconnect(); reject(new Error(`Expected ${count} images`)); }, 1000);
    const observer = new w.MutationObserver(() => {
      if (list.children.length !== count) return;
      clearTimeout(timeout);
      observer.disconnect();
      resolve();
    });
    observer.observe(list, { childList: true });
  });
  assert.equal(f.$("comment-images").hidden, false);
  assert.ok(f.$("comment-attach").querySelector('svg[aria-hidden="true"] path'));
  assert.equal(f.$("comment-attach").querySelector("svg rect"), null, "annotation attachment control uses a paperclip");
  assert.equal(f.$("comment-attach").parentElement, f.$("save-annotation").parentElement, "paperclip sits beside Add annotation");
  f.$("chat-input").value = "Leave this draft alone";
  f.select(9, 16, f.$("response").querySelector("[data-response-id]"));
  f.$("annotate-selection").click();
  const pasted = waitForCount(1);
  const event = new w.Event("paste", { cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { files: [picture("pasted.png")] } });
  f.$("comment").dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  await pasted;
  assert.match(list.querySelector("img").src, /^data:image\/png;base64,/);
  assert.equal(f.$("comment-file-status").textContent, "", "successful attachment shows no status text");
  const picked = waitForCount(2);
  const input = f.$("comment-file");
  Object.defineProperty(input, "files", { value: [picture("picked.png")] });
  input.dispatchEvent(new w.Event("change"));
  await picked;
  const comment = f.$("comment");
  comment.value = "What is this?";
  const enter = (modifiers = {}) => comment.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", cancelable: true, ...modifiers }));
  assert.equal(enter({ shiftKey: true }), true, "Shift+Enter remains available for newlines");
  assert.equal(enter({ isComposing: true }), true, "Enter can finish composing text without saving");
  assert.equal(enter({ repeat: true }), false, "holding Enter must not save a draft");
  assert.equal(f.$("annotations").children.length, 0);
  assert.equal(enter(), false);
  assert.equal(f.$("comment-dialog").open, false);
  assert.equal(f.$("annotations").querySelectorAll("img").length, 2);
  assert.equal(posts.length, 0, "saving the annotation does not send the batch");
  f.$("annotations").querySelector('[aria-label="Edit annotation"]').click();
  list.querySelector('[aria-label="Remove picked.png"]').click();
  f.add("See the image.");
  f.$("send").click();
  await tick();
  assert.equal(f.$("annotations").querySelectorAll("img").length, 1);
  f.$("send").click();
  await tick();
  assert.deepEqual(posts[0], posts[1]);
  assert.deepEqual(posts[0].annotations[0], {
    start: 9, end: 16, quote: "passage", responseId: "a1", comment: "See the image.",
    images: [{ name: "pasted.png", mimeType: "image/png", data: png }],
  });
  assert.equal(f.$("annotations").children.length, 0);
  assert.equal(f.$("chat-input").value, "Leave this draft alone");
});

test("a chat server without multi-file support cannot receive messages from the new page", async (t) => {
  const f = await fixture(t, { chatFetch: async () => ({ ok: true, json: async () => ({ mode: "chat", messages: [], busy: false }) }) });
  assert.equal(f.$("chat-form").hidden, true);
  assert.match(f.$("status").textContent, /chat server is outdated/);
});

test("mismatched assistant HTML fails closed as inert text", async (t) => {
  const f = await fixture(t, { chatFetch: async () => ({ ok: true, json: async () => ({
    mode: "chat", protocol: 2, cursor: "reply", busy: false,
    messages: [{ id: "reply", role: "assistant", text: "Expected reply", html: "<script>bad()</script>" }],
  }) }) });
  assert.match(f.$("response").textContent, /could not be rendered safely/);
  assert.equal(f.$("response").querySelector("script"), null);
});
