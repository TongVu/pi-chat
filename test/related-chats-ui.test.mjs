import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { startChatPage } from "../web/app.js";

const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const tick = () => new Promise((resolve) => setImmediate(resolve));
const json = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const row = (id, status = "saved", extra) => ({ id, name: id, cwd: "/fixture/main", status, canRead: true, ...extra });
const view = (liveId, current, continuedFrom = [], continuedIn = [], forkParent) => ({ liveId, current, continuedFrom, continuedIn, forkParent });

async function page(t, { request, data, width = 1400, narrow = false } = {}) {
  const dom = new JSDOM(html, { url: "http://127.0.0.1:12345/?tab=fictional#fixture-token", runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  t.after(() => window.close());
  window.innerWidth = width;
  window.matchMedia = () => ({ matches: narrow });
  const $ = (id) => window.document.getElementById(id);
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new window.Event("close")); };
  const timers = new Map();
  let nextId = 0;
  window.setTimeout = (fn, delay) => { timers.set(++nextId, { fn, delay }); return nextId; };
  window.clearTimeout = (id) => timers.delete(id);
  const calls = [];
  window.fetch = async (path, options) => {
    if (path === "/logo.png") return { ok: false };
    assert.equal(options.headers.Authorization, "Bearer fixture-token");
    const body = options.body && JSON.parse(options.body);
    calls.push({ path, body });
    if (path.startsWith("/api/response")) return json({ mode: "chat", protocol: 2, cursor: null, busy: false, messages: [], ...data });
    return request?.(path, body) ?? json({ error: "Fixture route not found" }, 404);
  };
  await startChatPage(window, { loadNotes: async () => undefined });
  function runTimer(delay) {
    const pending = [...timers].find(([, entry]) => entry.delay === delay);
    assert.ok(pending, `expected timer for ${delay} ms`);
    timers.delete(pending[0]);
    return pending[1].fn();
  }
  function input(id, text) {
    $(id).value = text;
    $(id).dispatchEvent(new window.Event("input", { bubbles: true }));
  }
  async function openPanel() { $("explorer-toggle").click(); await tick(); }
  function names() { return [...$("session-list").querySelectorAll(".session-name")].map((node) => node.textContent); }
  function link(label) { return $("session-list").querySelector(`button[aria-label^="${label}:"]`); }
  function submit() { $("continuation-form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); }
  return { window, $, calls, runTimer, input, openPanel, names, link, submit };
}

const context = { directory: "/fixture/main", projectKey: "verified-main-key" };

test("Fresh chat initializes an editable unsent draft without mutating the source", async (t) => {
  const source = row("source", "ready", { teamStatus: "blocked" });
  const fresh = row("destination", "ready");
  const text = "  Verified fictional handoff\n\nKeep the old team blocked.  \n";
  let complete = false;
  let dropStartResponse = true;
  let ackRequests = 0;
  const origin = await page(t, {
    data: { messages: [{ id: "r1", role: "assistant", text: "Unverified reply", html: "<p>Unverified reply</p>" }] },
    request(path, body) {
      if (path === "/api/related-chats") return json(view(source.id, source, [], complete ? [fresh] : []));
      if (path === "/api/continuation?id=source") return json(context);
      if (path === "/api/continuation") {
        if (dropStartResponse && body.action === "start") { dropStartResponse = false; throw new TypeError("Dropped response"); }
        return json(complete ? { state: "complete", destinationId: fresh.id } : { state: "pending" });
      }
    },
  });
  origin.input("chat-input", "Original unsent draft");
  const transcript = origin.$("response").innerHTML;
  assert.match(transcript, /Unverified reply/);
  await origin.openPanel();
  origin.$("continue-chat").click();
  await tick();
  assert.equal(origin.$("continuation-directory").textContent, context.directory);
  assert.equal(origin.$("continuation-text").value, "");
  origin.submit();
  origin.input("continuation-text", " \n ");
  origin.submit();
  assert.equal(origin.calls.filter(({ body }) => body?.action === "start").length, 0);
  origin.input("continuation-text", text);
  origin.submit();
  await tick();
  assert.match(origin.$("continuation-status").textContent, /Could not confirm/);
  origin.submit();
  await tick();
  const starts = origin.calls.filter(({ body }) => body?.action === "start");
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[0], starts[1], "ambiguous launch must reconcile using the same confirmation and ID");
  assert.deepEqual(starts[0].body, { action: "start", id: source.id, attemptId: starts[0].body.attemptId, ...context, text });
  assert.equal(origin.link("Continued in"), null);

  const destination = await page(t, { data: { continuationDraft: true }, request(path, body) {
    if (path === "/api/continuation/draft") {
      if (!body) return json({ state: "draft", text });
      assert.deepEqual(body, {});
      if (++ackRequests === 1) throw new TypeError("Dropped acknowledgement response");
      complete = true;
      return json({ state: "complete", destinationId: fresh.id });
    }
    if (path === "/api/related-chats") return json(view(fresh.id, fresh, complete ? [source] : []));
  } });
  await tick();
  assert.equal(destination.$("chat-input").value, text);
  assert.equal(destination.$("chat-input").readOnly, false);
  assert.equal(destination.$("chat-send").disabled, false, "normal input controls recognize the draft");
  assert.equal(destination.$("response").textContent.trim(), "");
  destination.input("chat-input", "Edited new draft");
  destination.runTimer(1000);
  await tick();
  await destination.runTimer(5000);
  assert.equal(destination.$("chat-input").value, "Edited new draft");
  assert.equal(destination.calls.filter(({ path, body }) => path === "/api/continuation/draft" && !body).length, 1);
  origin.runTimer(1000);
  await tick();
  assert.equal(origin.$("continuation-dialog").open, false);
  assert.ok(origin.link("Continued in"));
  await destination.openPanel();
  assert.ok(destination.link("Continued from"));
  assert.equal(origin.$("response").innerHTML, transcript);
  assert.equal(origin.$("chat-input").value, "Original unsent draft");
  assert.match(origin.$("session-list").textContent, /Teams · Blocked/);
  assert.ok([...origin.calls, ...destination.calls].every(({ path }) => !/^\/api\/(chat|team)/.test(path)));

  let deliver;
  const late = await page(t, { data: { continuationDraft: true }, request(path) {
    assert.equal(path, "/api/continuation/draft");
    return new Promise((resolve) => { deliver = resolve; });
  } });
  late.input("chat-input", "User's newer draft");
  late.input("chat-input", "");
  deliver(json({ state: "draft", text }));
  await tick();
  assert.equal(late.$("chat-input").value, "");
  assert.equal(late.calls.filter(({ path }) => path === "/api/continuation/draft").length, 1, "do not ACK an uninstalled draft");
});

test("Failed or cancelled confirmation keeps handoff text for an explicit retry", async (t) => {
  let attempts = 0;
  let storeAvailable = false;
  const f = await page(t, { request(path, body) {
    if (path === "/api/related-chats") return json(view("live", row("live", "ready")));
    if (path === "/api/continuation?id=live") return storeAvailable ? json(context)
      : json({ error: "Could not verify the source chat’s session store. Reopen this chat in Pi with its original writable --session-dir and retry." }, 400);
    if (path === "/api/continuation") {
      if (body.action === "start" && ++attempts === 1) return json({ state: "failed", error: "The Main directory changed. Verify it again." });
      if (body.action === "cancel") return json({ state: "cancelled" });
      return json({ state: "pending" });
    }
  } });
  await f.openPanel();
  f.$("continue-chat").click();
  await tick();
  const text = "  Fictional handoff to retain\n\n";
  f.input("continuation-text", text);
  assert.match(f.$("continuation-status").textContent, /original writable --session-dir/);
  assert.equal(f.$("continuation-submit").disabled, true);
  f.submit();
  assert.equal(attempts, 0);
  storeAvailable = true;
  f.$("continuation-verify").click();
  await tick();
  assert.equal(f.$("continuation-directory").textContent, context.directory);
  assert.equal(f.$("continuation-text").value, text);
  f.submit();
  await tick();
  assert.match(f.$("continuation-status").textContent, /Main directory changed/);
  assert.equal(f.$("continuation-dialog").open, true);
  assert.equal(f.$("continuation-text").value, text);
  assert.equal(f.$("continuation-submit").disabled, true);
  f.$("continuation-verify").click();
  await tick();
  f.submit();
  await tick();
  f.$("continuation-cancel").click();
  await tick();
  assert.equal(f.$("continuation-dialog").open, false);
  const actions = f.calls.filter(({ body }) => body).map(({ body }) => body);
  assert.notEqual(actions[0].attemptId, actions[1].attemptId);
  assert.deepEqual(actions[1], { action: "start", id: "live", attemptId: actions[1].attemptId, ...context, text });
  assert.deepEqual(actions[2], { action: "cancel", id: "live", attemptId: actions[1].attemptId });
  assert.equal(f.link("Continued in"), null);
  assert.doesNotMatch(f.$("explorer-status").textContent, /Fresh chat opened/);
  f.$("continue-chat").click();
  await tick();
  assert.equal(f.$("continuation-text").value, text);
});

test("Related chat status matches Dashboard independently of selection and Teams", async (t) => {
  const ready = row("ready", "ready", { teamStatus: "blocked" });
  const working = row("working", "working", { teamStatus: "review-ready" });
  const others = [row("saved", "saved", { teamStatus: "working" }), row("offline", "disconnected", { terminalWorking: true }),
    row("error", "error"), row("unknown-live", "connected"), row("unknown", "future-value")];
  const f = await page(t, { request(path) {
    if (path === "/api/related-chats") return json(view(ready.id, ready, [working], others));
    if (path === "/api/related-chats?id=working") return json(view(ready.id, working, [], [ready]));
    if (path === "/api/session?id=working") return json({ messages: [] });
  } });
  await f.openPanel();
  const indicators = () => [...f.$("session-list").querySelectorAll(".session-indicator")];
  assert.deepEqual(indicators().map((node) => node.className.split(" ").slice(1).join(" ")), [
    "ready", "working", "saved", "disconnected terminal-working", "error", "connected", "unavailable",
  ]);
  assert.deepEqual(indicators().map((node) => node.getAttribute("aria-label")), [
    "Ready to chat", "In progress", "Saved", "Disconnected · Working in Terminal", "Error", "Connected · status unavailable", "Status unavailable",
  ]);
  const selected = () => f.$("session-list").querySelectorAll('[aria-current="true"]');
  assert.equal(selected().length, 1);
  assert.match(selected()[0].textContent, /Teams · Blocked/);
  assert.deepEqual([...f.$("session-list").querySelectorAll(".related-team-status")].map((node) => node.textContent), ["Teams · Blocked", "Teams · Review ready", "Teams · Working"]);
  f.link("Continued from").click();
  await tick();
  assert.equal(selected().length, 1);
  assert.equal(selected()[0].querySelector(".session-name").textContent, "working");
  assert.match(selected()[0].textContent, /Teams · Review ready/);
  assert.equal(indicators()[1].getAttribute("aria-label"), "Ready to chat");
});

test("Related chats shows only explicit neighbors and opens the existing Dashboard", async (t) => {
  const live = row("Bearing", "ready", { id: "live", canClone: true });
  const from = row("Origin", "saved", { id: "origin-id" });
  const next = row("Follow-up", "saved", { id: "next-id" });
  const far = row("Second hop");
  const parent = row("Fork parent");
  const unrelated = row("Bearing (same checkout and branch)");
  const f = await page(t, { request(path) {
    if (path === "/api/related-chats") return json(view(live.id, live, [from], [next], parent));
    if (path === "/api/related-chats?id=next-id") return json(view(live.id, { ...next, name: "Renamed follow-up" }, [live], [far]));
    if (path === "/api/session?id=next-id") return json({ messages: [] });
    if (path === "/api/session/clone" || path === "/api/dashboard/open") return json({});
    if (path === "/api/sessions") return json({ current: live, sessions: [live, from, next, far, unrelated, parent] });
  } });
  await f.openPanel();
  assert.deepEqual(f.names(), ["Bearing", "Origin", "Follow-up", "Fork parent"]);
  assert.equal(f.link("Branched from").textContent, parent.name);
  assert.equal(f.$("chat-explorer").querySelector("input, details, [data-mode], #refresh-sessions"), null);
  assert.ok(!f.calls.some(({ path }) => path === "/api/sessions"));
  f.$("session-list").querySelector(".session-clone").click();
  f.$("explorer-dashboard").click();
  await tick();
  assert.deepEqual(f.calls.filter(({ body }) => body), [{ path: "/api/session/clone", body: { id: "live" } }, { path: "/api/dashboard/open", body: {} }]);
  f.link("Continued in").click();
  await tick();
  assert.deepEqual(f.names(), ["Renamed follow-up", "Bearing", "Second hop"]);
  assert.ok(f.calls.some(({ path }) => path === "/api/session?id=next-id"));
  f.link("Continued from").click();
  await tick();
  assert.deepEqual(f.names(), ["Bearing", "Origin", "Follow-up", "Fork parent"]);
  assert.equal(f.$("saved-conversation").hidden, true);
});

test("Explorer preserves keyboard and layout boundaries without changing the source composer", async (t) => {
  const css = await readFile(new URL("../web/style.css", import.meta.url), "utf8");
  assert.match(css, /#chat-explorer:not\(\[hidden\]\) \{ grid-area: 1 \/ 2;/);
  assert.match(css, /@media \(max-width: 760px\)[^{]*\{[^]*?#chat-explorer:not\(\[hidden\]\) \{ grid-area: 2 \/ 1;/);
  assert.match(css, /\.session-row \{[^}]*border-radius: 10px;/);
  assert.match(css, /\.session-row\[aria-current="true"\] \{[^}]*background:/);
  const f = await page(t, { request(path) {
    if (path === "/api/related-chats") return json(view("live", row("live", "ready")));
    if (path === "/api/continuation?id=live") return json(context);
  } });
  const { window, $ } = f;
  const { document } = window;
  f.input("chat-input", "Keep this source draft");
  const composer = $("chat-form");
  const snapshot = composer.outerHTML;
  const openByKeyboard = () => document.dispatchEvent(new window.KeyboardEvent("keydown", { code: "Digit3", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  assert.equal(openByKeyboard(), false);
  await tick();
  assert.equal(document.activeElement, $("explorer-dashboard"));
  const handle = $("chat-explorer-resize");
  const width = () => Number(handle.getAttribute("aria-valuenow"));
  const before = width();
  handle.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", cancelable: true }));
  assert.equal(width(), before + 16);
  $("continue-chat").click();
  await tick();
  assert.equal(document.activeElement, $("continuation-text"));
  assert.equal(composer.contains($("continuation-dialog")), false);
  f.input("continuation-text", "Retry this separately");
  $("continuation-dialog").dispatchEvent(new window.Event("cancel", { cancelable: true }));
  assert.equal($("continuation-dialog").open, false);
  assert.equal(document.activeElement, $("continue-chat"));
  assert.equal($("continuation-text").value, "Retry this separately");
  assert.equal(openByKeyboard(), false);
  assert.equal($("chat-explorer").hidden, true);
  assert.equal(document.activeElement, $("explorer-toggle"));
  assert.equal(composer.outerHTML, snapshot);
  assert.equal($("chat-input").value, "Keep this source draft");
  assert.equal($("conversation").contains(composer), true);
  assert.equal($("chat-tools").hidden, false);
  assert.equal($("chat-form").hidden, false);
  assert.ok(f.calls.every(({ body }) => !body), "opening and cancelling before confirmation make no mutations");
});
