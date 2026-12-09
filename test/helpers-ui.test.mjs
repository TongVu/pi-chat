import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { createHelpers } from "../src/helpers.ts";
import { renderMarkdown } from "../src/markdown.ts";
import { startChatServer } from "../src/server.ts";
import { mountHelpers } from "../web/chat/helpers.js";

const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
function setup(t) {
  const dom = new JSDOM(html, { url: "http://localhost" });
  const { window } = dom;
  window.HTMLDialogElement.prototype.showModal = function() { this.open = true; };
  window.HTMLDialogElement.prototype.close = function() { this.open = false; this.dispatchEvent(new window.Event("close")); };
  t.after(() => window.close());
  return window;
}
const cardFor = (document, name) => [...document.querySelectorAll(".helper-card")].find(card => card.querySelector("strong")?.textContent === name);
const tick = () => new Promise(resolve => setImmediate(resolve));
const snapshot = () => ({ revision: 1, enabled: false, canStop: false,
  models: [{ key: JSON.stringify(["openai", "gpt-6-luna"]), label: "Luna (openai)", efforts: ["medium", "high"] }, { key: JSON.stringify(["openai", "gpt-6-mini"]), label: "Mini (openai)", efforts: ["low", "high"] }],
  profiles: { scout: { model: JSON.stringify(["openai", "gpt-6-luna"]), effort: "high" }, verifier: { model: JSON.stringify(["openai", "gpt-6-luna"]), effort: "high" } },
  cards: { scout: { id: "scout", status: "ready", activity: [] }, verifier: { id: "verifier", status: "ready", activity: [] } } });

test("Sub-agents permission reflects the enabled controller default and opt-out", async (t) => {
  let launches = 0;
  const controller = createHelpers({ cwd: process.cwd(), openWorker: async () => { launches++; } });
  const posts = [];
  const api = async (path, body) => {
    assert.equal(path, "/api/helpers");
    if (body) {
      posts.push(body);
      assert.equal(body.action, "toggle");
      controller.setEnabled(body.enabled);
    }
    return controller.snapshot();
  };
  const open = async () => {
    const window = setup(t);
    const ui = mountHelpers(window, { api });
    await ui.refresh(true);
    return window.document.getElementById("helpers-enabled");
  };
  assert.equal(controller.snapshot().enabled, true);
  const checkbox = await open();
  assert.equal(checkbox.checked, true);
  assert.deepEqual(posts, [], "reading the default does not submit permission");
  checkbox.click();
  await tick();
  assert.deepEqual(posts, [{ action: "toggle", enabled: false }]);
  assert.equal(controller.snapshot().enabled, false);
  assert.equal(checkbox.checked, false);
  assert.equal((await open()).checked, false, "a new monitor reads the same chat's opt-out");
  assert.equal(controller.arm("after-opt-out", 1), undefined);
  await assert.rejects(controller.dispatch([{ id: "scout", brief: "Inspect a fixture" }], { requestId: "after-opt-out", branch: 1 }), /not authorized/);
  assert.equal(launches, 0);
  assert.deepEqual(Object.values(controller.snapshot().cards).map(({ status }) => status), ["ready", "ready"]);
});

test("helper roster opens separate settings and preserves keyboard search during live activity", async (t) => {
  const window = setup(t), { document } = window;
  const state = snapshot(), calls = [];
  let gets = 0;
  const api = async (_path, body) => {
    if (!body) gets++;
    else {
      calls.push(body);
      state.revision++;
      if (body.action === "toggle") state.enabled = body.enabled;
      if (body.action === "profile") state.profiles[body.id] = { model: body.model, effort: body.effort };
    }
    return structuredClone(state);
  };
  const ui = mountHelpers(window, { api });
  await ui.refresh(true);
  const scout = cardFor(document, "Scout"), verifier = cardFor(document, "Verifier");
  const dialog = document.getElementById("helper-dialog");
  const permission = document.getElementById("helpers-enabled");
  assert.ok(scout && verifier);
  assert.deepEqual([...document.querySelectorAll(".helper-state")].map(x => x.textContent), ["Ready", "Ready"]);
  assert.equal(permission.checked, false);
  assert.equal(document.getElementById("helpers-status").textContent, "");
  scout.click();
  assert.deepEqual(calls, [], "opening settings never grants permission or starts work");
  assert.equal(dialog.open, true);
  assert.equal(dialog.closest("#chat-tools"), null, "details must not expand the sidebar");
  assert.equal(document.activeElement.id, "helper-dialog-close");
  assert.equal(dialog.querySelector("h2").textContent, "Scout");
  const input = dialog.querySelector("[role=combobox]");
  const press = (key) => {
    const event = new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    return event;
  };
  input.focus(); input.value = "mini"; input.dispatchEvent(new window.Event("input", { bubbles: true }));
  const option = dialog.querySelector("[role=option]");
  assert.equal(option.textContent, "Mini (openai)");
  assert.equal(press("ArrowDown").defaultPrevented, true);
  assert.equal(input.getAttribute("aria-activedescendant"), option.id);
  state.cards.scout = { status: "working", activity: [{ kind: "read", path: "src/live.js" }] };
  await ui.refresh(++state.revision);
  assert.equal(document.activeElement, input);
  assert.equal(input.value, "mini");
  assert.equal(input.getAttribute("aria-activedescendant"), option.id);
  assert.equal(dialog.querySelector("#helper-dialog-state").textContent, "Working");
  assert.match(dialog.querySelector("#helper-run-details").textContent, /src\/live\.js/);
  const getsBeforeProfile = gets;
  assert.equal(press("Escape").defaultPrevented, true);
  assert.equal(input.getAttribute("aria-expanded"), "false");
  assert.equal(dialog.open, true);
  assert.equal(press("ArrowUp").defaultPrevented, true);
  assert.equal(press("Enter").defaultPrevented, true);
  await tick();
  assert.deepEqual(calls, [{ action: "profile", id: "scout", model: JSON.stringify(["openai", "gpt-6-mini"]), effort: "high" }]);
  assert.equal(gets, getsBeforeProfile, "profile POST response updates the monitor without a follow-up GET");
  assert.equal(document.activeElement, dialog.querySelector("[role=combobox]"));
  assert.equal(dialog.querySelector("[aria-pressed=true]")?.textContent, "High");
  document.getElementById("helper-dialog-close").click();
  assert.equal(dialog.open, false);
  assert.equal(document.activeElement, scout);
  verifier.click();
  assert.equal(dialog.querySelector("h2").textContent, "Verifier");
  assert.equal(dialog.querySelector("[role=combobox]").value, "Luna (openai)");
  dialog.close();
  assert.equal(document.activeElement, verifier);
  permission.click();
  await tick();
  assert.deepEqual(calls.at(-1), { action: "toggle", enabled: true });
  assert.equal(permission.checked, true);
  assert.equal(document.getElementById("helpers-status").textContent, "");
});

test("helper revision hints skip unchanged snapshots and fetch changed state", async (t) => {
  const window = setup(t);
  const state = snapshot(); let gets = 0;
  const ui = mountHelpers(window, { api: async () => { gets++; return structuredClone(state); } });
  await ui.refresh(true);
  await new Promise(resolve => setImmediate(resolve));
  const initialGets = gets;
  assert.ok(initialGets >= 1);
  await ui.refresh(state.revision);
  assert.equal(gets, initialGets, "unchanged helpersRevision avoids another API snapshot");
  state.revision++;
  state.cards.scout = { id: "scout", status: "working", activity: [] };
  await ui.refresh(state.revision);
  assert.equal(gets, initialGets + 1);
  assert.equal(cardFor(window.document, "Scout").querySelector(".helper-state").textContent, "Working");
});

test("concurrent helper revision refreshes coalesce and fetch the newest revision", async (t) => {
  const window = setup(t);
  const state = snapshot(); let gets = 0, finishDelayed;
  const ui = mountHelpers(window, { api: async () => {
    gets++;
    if (gets === 2) return new Promise(resolve => { finishDelayed = resolve; });
    return structuredClone(state);
  } });
  await ui.refresh(true);
  await new Promise(resolve => setImmediate(resolve));
  const baseline = gets;
  state.revision = 2;
  const responseTwo = structuredClone(state);
  const first = ui.refresh(2);
  await new Promise(resolve => setImmediate(resolve));
  const concurrent = ui.refresh(3);
  assert.equal(gets, baseline + 1, "only one refresh is in flight");
  state.revision = 3;
  state.cards.scout = { id: "scout", status: "working", activity: [] };
  finishDelayed(responseTwo);
  await Promise.all([first, concurrent]);
  assert.equal(gets, baseline + 2, "a newer pending revision is fetched after the coalesced response");
  assert.equal(cardFor(window.document, "Scout").querySelector(".helper-state").textContent, "Working");
});

test("helper finding Markdown is rendered safely while raw finding and controls remain intact", async (t) => {
  const window = setup(t), state = snapshot();
  const finding = "## Scout report\n\n- reviewed files\n\n```js\nconst ok = true;\n```\n\n[good](https://example.com) [bad](javascript:alert(1)) <img src=x onerror=alert(1)>";
  state.cards.scout = { id: "scout", status: "done", finding, findingMarkdown: renderMarkdown(finding) };
  const ui = mountHelpers(window, { api: async () => structuredClone(state) });
  await ui.refresh(true);
  cardFor(window.document, "Scout").click();
  const details = window.document.getElementById("helper-run-details");
  const report = details.querySelector(".helper-text.markdown-body");
  assert.ok(report.querySelector("h2"));
  assert.ok(report.querySelector("ul li"));
  assert.ok(report.querySelector("pre code"));
  assert.equal(report.querySelector('a[href="https://example.com/"]')?.textContent, "good");
  assert.equal(report.querySelectorAll("a").length, 1);
  assert.equal(report.querySelector("img, [onerror]"), null);
  assert.match(report.textContent, /<img src=x onerror=alert\(1\)>/);
  assert.equal(state.cards.scout.finding, finding, "raw finding remains available unchanged");
  assert.equal(details.querySelector(".helper-state"), null);
  assert.ok(window.document.getElementById("helper-dialog-close"));
});

test("Helper run details render safe Markdown from authenticated findings without stale content", async (t) => {
  const prose = (heading, item) => [`## ${heading}`, "", `- ${item}`, "", "[good](https://example.com) [bad](javascript:alert(1))", "", "```js", "const ok = true;", "```", "", "<img src=x onerror=alert(1)>"].join("\n");
  const state = snapshot();
  state.revision = 1; state.canStop = true; state.requestId = "markdown-stop";
  state.cards.scout = { id: "scout", status: "done", brief: "Scout brief stays plain", finding: prose("Scout latest", "read source"), activity: [] };
  state.cards.verifier = { id: "verifier", status: "done", brief: "Verifier brief stays plain", finding: prose("Verifier latest", "checked boundary"), activity: [] };
  let delayNext, finishDelayed;
  const helpers = {
    snapshot: () => structuredClone(state),
    stop: (id) => {
      if (id !== state.requestId) return false;
      state.revision = 3; state.canStop = false;
      state.cards.scout.finding = prose("Scout newest", "latest scan");
      state.cards.verifier.finding = prose("Verifier newest", "latest check");
      return true;
    },
    setEnabled() {}, updateProfile() {},
  };
  const server = await startChatServer({ chat: { helpers } });
  t.after(server.close);
  const url = new URL(server.url), origin = url.origin;
  const auth = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: origin };
  let delayedPromise;
  const api = async (path, body) => {
    const response = await fetch(new URL(path, origin), { method: body ? "POST" : "GET",
      headers: { ...auth, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status });
    if (path === "/api/helpers" && !body && delayNext) {
      delayNext = false;
      delayedPromise = new Promise((resolve) => { finishDelayed = () => resolve(data); });
      return delayedPromise;
    }
    return data;
  };
  const window = setup(t), ui = mountHelpers(window, { api });
  await ui.refresh(true);
  for (const [id, name] of [["scout", "Scout"], ["verifier", "Verifier"]]) {
    cardFor(window.document, name).click();
    const report = [...window.document.querySelectorAll("#helper-run-details .helper-text")].at(-1);
    assert.ok(report.querySelector("h2"));
    assert.ok(report.querySelector("ul li"));
    assert.ok(report.querySelector("pre code"));
    assert.equal(report.querySelector('a[href="https://example.com/"]')?.textContent, "good");
    assert.equal(report.querySelectorAll("a").length, 1);
    assert.equal(report.querySelector("img, [onerror]"), null);
    assert.equal(state.cards[id].finding.includes("<img src=x"), true, "raw finding remains unchanged");
    assert.match(window.document.querySelector("#helper-run-details .helper-text").textContent, /brief stays plain/);
  }
  state.revision = 2;
  state.cards.scout.finding = prose("Scout stale", "older poll");
  delayNext = true;
  const oldPoll = ui.refresh(2);
  for (let i = 0; i < 10 && !finishDelayed; i++) await tick();
  assert.equal(typeof finishDelayed, "function", "older poll came from the authenticated helper API");
  window.document.getElementById("helpers-stop").click();
  for (let i = 0; i < 100 && ![...window.document.querySelectorAll("#helper-run-details .helper-text")].at(-1)?.textContent.includes("Verifier newest"); i++) await tick();
  assert.match([...window.document.querySelectorAll("#helper-run-details .helper-text")].at(-1).textContent, /Verifier newest/, "newer authenticated snapshot is displayed before the held older poll resolves");
  assert.equal(state.revision, 3);
  finishDelayed();
  await oldPoll;
  cardFor(window.document, "Scout").click();
  const latestReport = [...window.document.querySelectorAll("#helper-run-details .helper-text")].at(-1);
  assert.match(latestReport.textContent, /Scout newest/);
  assert.doesNotMatch(latestReport.textContent, /Scout stale/);
  assert.equal(window.document.getElementById("helpers-stop").hidden, true);
});

test("helper cards render coverage independently of worker reports; stop is exposed", async (t) => {
  const window = setup(t), { document } = window;
  const state = snapshot(); state.revision++; state.canStop = true; state.requestId = "turn-123";
  state.cards.scout = { id: "scout", status: "working", model: JSON.stringify(["openai", "gpt-6-luna"]), effort: "high", brief: "Inspect <source>", activity: [{ kind: "search", path: "src", query: "needle" }] };
  const calls = [];
  const ui = mountHelpers(window, { api: async (_path, body) => { if (body) calls.push(body); return structuredClone(state); } });
  await ui.refresh(true);
  assert.equal(document.getElementById("helpers-stop").hidden, false);
  document.getElementById("helpers-stop").click(); await tick();
  assert.deepEqual(calls.find(c => c.action === "stop"), { action: "stop", requestId: "turn-123" });
  const scout = cardFor(document, "Scout");
  scout.click();
  const dialog = document.getElementById("helper-dialog");
  const details = document.getElementById("helper-run-details");
  assert.ok(dialog.querySelector('[aria-label="Scout model"]'), "settings remain available after a finished run");
  assert.match(details.textContent, /Search literal content · src · needle/);
  assert.doesNotMatch(details.textContent, /Complete|Limited coverage|Worker report/);
  state.cards.scout.activity[0].coverage = "limited";
  state.cards.scout.activity.push({ kind: "list", path: "src/small", coverage: "complete" }, { kind: "search", path: "../sibling", query: "needle", coverage: "error" }, { kind: "read", path: "src/a.ts" });
  await ui.refresh(++state.revision);
  assert.match(scout.textContent, /Working/);
  assert.deepEqual([...details.querySelectorAll(".helper-activity li")].map(node => node.textContent), [
    "Search literal content · src · needle · Limited coverage", "List paths · src/small · Complete for this scope",
    "Search literal content · ../sibling · needle · Request failed", "Read · src/a.ts",
  ]);
  assert.match(details.textContent, /relative project subtree or read a known file directly/);
  Object.assign(state.cards.scout, { status: "done", finding: "<b>not markup</b>" });
  await ui.refresh(++state.revision);
  assert.match(scout.textContent, /Finished/);
  assert.match(details.textContent, /Limited coverage/);
  assert.match(details.textContent, /Worker report \(not independently verified\)/);
  assert.match(details.textContent, /Launch settings: Luna \(openai\) · high/);
  assert.deepEqual([...details.querySelectorAll(".helper-text")].map(node => node.textContent), ["Inspect <source>", "<b>not markup</b>"]);
  assert.equal(details.querySelector(".helper-text b"), null, "worker finding is rendered as text");
});
