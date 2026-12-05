import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";
import { JSDOM } from "jsdom";
import { renderMarkdown } from "../src/markdown.ts";
import { startChatPage } from "../web/app.js";

const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const logo = await readFile(new URL("../web/logo.png", import.meta.url));
const tooltips = new Script(await readFile(new URL("../web/tooltips.js", import.meta.url), "utf8"), { filename: "web/tooltips.js" });
const preferenceKey = "pi-chat:team-desktop-notifications";
const json = (data) => ({ ok: true, json: async () => data });
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate, message) {
  for (let i = 0; i < 50; i++) {
    if (predicate()) return;
    await tick();
  }
  assert.ok(predicate(), message);
}
const teamState = (overrides = {}) => ({ phase: "idle", revision: 0, roles: [], ...overrides });
const response = (overrides = {}) => ({ mode: "chat", protocol: 2, cursor: "initial", messages: [], busy: false, team: true,
  teamPolling: { revision: 0, active: false }, ...overrides });

async function pageFixture(t, { initial = response(), onPoll = () => response(), permission = "granted", requestPermission, storage, visibility = "visible", savedSessions = false, onTeam = () => teamState() } = {}) {
  const dom = new JSDOM(html, { url: "http://127.0.0.1:12345/?tab=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa#test-token", runScripts: "outside-only" });
  const { window } = dom;
  t.after(() => window.close());
  let visible = visibility;
  Object.defineProperty(window.document, "visibilityState", { configurable: true, get: () => visible });
  const requests = [], delivered = [];
  let shouldThrow = false, constructorAttempts = 0, permissionRequests = 0, polls = 0, teamReads = 0;
  const permissionState = { value: permission };
  window.Notification = class {
    static get permission() { return permissionState.value; }
    static requestPermission() {
      permissionRequests++;
      return requestPermission ? requestPermission() : Promise.resolve(permissionState.value);
    }
    constructor(title, options) {
      constructorAttempts++;
      if (shouldThrow) throw new Error("notification constructor failed");
      delivered.push({ title, ...options });
    }
  };
  const timers = new Map();
  let nextTimer = 0;
  window.setTimeout = (fn, delay) => { timers.set(++nextTimer, { fn, delay }); return nextTimer; };
  window.clearTimeout = (id) => timers.delete(id);
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new window.Event("close")); };
  window.Range.prototype.getBoundingClientRect = () => ({ left: 100, top: 150, bottom: 170 });
  if (storage) for (const [key, value] of Object.entries(storage)) window.localStorage.setItem(key, value);
  window.fetch = async (path, options = {}) => {
    if (path === "/logo.png") return { ok: true, arrayBuffer: async () => logo };
    assert.equal(options.headers?.Authorization, "Bearer test-token", `authenticated fetch: ${path}`);
    if (path === "/api/response" || path.startsWith("/api/response?")) {
      requests.push(path);
      const pollIndex = polls++;
      if (pollIndex === 0) return json(initial);
      const result = await onPoll(pollIndex, path);
      if (result instanceof Error) throw result;
      return json(result);
    }
    if (path.startsWith("/api/team")) {
      teamReads++;
      return json(onTeam(teamReads));
    }
    if (path === "/api/sessions") {
      if (!savedSessions) return json({ current: { id: "live", cwd: "/project", name: "Live" }, sessions: [], canOpen: false });
      return json({ current: { id: "live", cwd: "/project", name: "Live" }, sessions: [{ id: "saved", cwd: "/project", name: "Saved" }], canOpen: false });
    }
    if (path.startsWith("/api/session?")) return json({ messages: [{ id: "saved-reply", role: "assistant", text: "Saved transcript" }] });
    if (path === "/api/activity") return json({ sessions: [] });
    if (path === "/api/close") return json({});
    throw new Error(`Unexpected fetch ${path}`);
  };
  tooltips.runInContext(dom.getInternalVMContext());
  await startChatPage(window, { tooltipFactory: window.createTooltips });
  const $ = (id) => window.document.getElementById(id);
  for (let i = 0; $("team-view-toggle").hidden && i < 50; i++) await tick();
  assert.equal($("team-view-toggle").hidden, false, "the live poll mounted the Team controls");
  const nextPoll = () => {
    const entry = [...timers].find(([, item]) => item.delay === 0 || item.delay >= 1000);
    assert.ok(entry, "expected scheduled authenticated poll");
    timers.delete(entry[0]);
    return entry[1].fn();
  };
  const setVisibility = (value) => {
    visible = value;
    window.document.dispatchEvent(new window.Event("visibilitychange"));
  };
  const enable = async () => { $("team-notifications-toggle").click(); await tick(); };
  return { window, $, requests, delivered, timers, nextPoll, setVisibility, enable, permissionState,
    permissionRequests: () => permissionRequests, constructorAttempts: () => constructorAttempts,
    setThrowing: (value) => { shouldThrow = value; }, teamReads: () => teamReads,
    get hidden() { return visible === "hidden"; } };
}

const notice = (kind, key, overrides = {}) => response({ teamNotice: { kind, key }, ...overrides });

test("Teams notification permission is requested only from Enable", async (t) => {
  const dismissed = await pageFixture(t, { permission: "default", requestPermission: async () => "default" });
  assert.equal(dismissed.permissionRequests(), 0, "page mount never prompts");
  await dismissed.nextPoll();
  assert.equal(dismissed.permissionRequests(), 0, "polling never prompts");
  dismissed.$("team-notifications-toggle").click();
  assert.equal(dismissed.permissionRequests(), 1, "Enable invokes requestPermission synchronously from its click handler");
  await tick();
  assert.equal(dismissed.$("team-notifications-toggle").getAttribute("aria-pressed"), "false", "dismissal does not opt in");
  assert.match(dismissed.$("team-notifications-status").textContent, /not granted/);

  const granted = await pageFixture(t, { permission: "granted" });
  assert.equal(granted.permissionRequests(), 0);
  await granted.enable();
  assert.equal(granted.$("team-notifications-toggle").getAttribute("aria-pressed"), "true", "existing browser grant needs no prompt");
  assert.equal(granted.permissionRequests(), 0);

  const denied = await pageFixture(t, { permission: "denied" });
  await denied.enable();
  assert.equal(denied.permissionRequests(), 0);
  assert.equal(denied.$("team-notifications-toggle").getAttribute("aria-pressed"), "false");
  assert.match(denied.$("team-notifications-status").textContent, /blocked/);
  assert.ok(denied.$("team-status"), "existing in-app Team status remains available");

  const unsupported = await pageFixture(t);
  unsupported.window.Notification = undefined;
  await unsupported.enable();
  assert.equal(unsupported.permissionRequests(), 0);
  assert.match(unsupported.$("team-notifications-status").textContent, /unavailable in this browser/);

  const thrown = await pageFixture(t, { permission: "default", requestPermission: () => { throw new Error("permission request threw"); } });
  thrown.$("team-notifications-toggle").click();
  await tick();
  assert.equal(thrown.$("team-notifications-toggle").getAttribute("aria-pressed"), "false");
  assert.match(thrown.$("team-notifications-status").textContent, /Could not request/);

  const rejected = await pageFixture(t, { permission: "default", requestPermission: () => Promise.reject(new Error("permission request rejected")) });
  rejected.$("team-notifications-toggle").click();
  await tick();
  assert.equal(rejected.permissionRequests(), 1);
  assert.equal(rejected.$("team-notifications-toggle").getAttribute("aria-pressed"), "false");
  assert.match(rejected.$("team-notifications-status").textContent, /Could not request/);
});

test("Teams notification opt-in persists independently of browser permission", async (t) => {
  const fresh = await pageFixture(t, { permission: "granted" });
  assert.equal(fresh.$("team-notifications-toggle").getAttribute("aria-pressed"), "false", "grant alone does not opt into app notifications");
  await fresh.enable();
  const enabledStorage = { [preferenceKey]: fresh.window.localStorage.getItem(preferenceKey) };
  assert.equal(enabledStorage[preferenceKey], "on");
  const reloaded = await pageFixture(t, { permission: "granted", storage: enabledStorage, initial: notice("action", "baseline") });
  assert.equal(reloaded.$("team-notifications-toggle").getAttribute("aria-pressed"), "true", "same-origin reload restores Enable");
  assert.equal(reloaded.permissionRequests(), 0, "reload never prompts");
  assert.deepEqual(reloaded.delivered, [], "initial notice is baselined silently");
  reloaded.$("team-notifications-toggle").click();
  const disabledStorage = { [preferenceKey]: reloaded.window.localStorage.getItem(preferenceKey) };
  assert.equal(disabledStorage[preferenceKey], "off");
  const disabledReload = await pageFixture(t, { permission: "granted", storage: disabledStorage });
  assert.equal(disabledReload.$("team-notifications-toggle").getAttribute("aria-pressed"), "false", "Disable survives same-origin reload");

  const revoked = await pageFixture(t, { permission: "granted", storage: enabledStorage, visibility: "hidden",
    onPoll: () => notice("result", "revoked") });
  revoked.permissionState.value = "denied";
  revoked.window.document.dispatchEvent(new revoked.window.Event("visibilitychange"));
  assert.match(revoked.$("team-notifications-status").textContent, /browser permission is not granted/);
  await revoked.nextPoll();
  assert.deepEqual(revoked.delivered, [], "current browser permission is required despite saved opt-in");
  assert.equal(revoked.$("team-notifications-toggle").getAttribute("aria-pressed"), "true", "revocation does not silently change app preference");
});

test("Teams notifications respect live chat visibility and use generic copy", async (t) => {
  const notices = [notice("action", "visible"), notice("action", "visible"), notice("result", "background"),
    notice("action", "saved-session"), notice("result", "disabled-replay"), notice("result", "disabled-replay")];
  const f = await pageFixture(t, { permission: "granted", savedSessions: true, onPoll: () => notices.shift() });
  await f.enable();
  await f.nextPoll();
  assert.deepEqual(f.delivered, [], "visible live chat suppresses the notice and consumes its key");
  f.setVisibility("hidden");
  await f.nextPoll();
  assert.deepEqual(f.delivered, [], "a key first seen while live chat is visible does not alert later");
  await f.nextPoll();
  assert.deepEqual(f.delivered.map(({ title, body }) => [title, body]), [["Pi Chat Teams", "Result ready"]]);

  f.setVisibility("visible");
  f.$("explorer-toggle").click();
  await tick();
  const saved = [...f.window.document.querySelectorAll(".session-open")].find(button => button.textContent.includes("Saved"));
  assert.ok(saved, "unrelated saved session is present in the actual explorer");
  saved.click();
  await tick();
  assert.equal(f.$("chat-input").readOnly, true, "the live chat is no longer the visible conversation");
  await f.nextPoll();
  assert.equal(f.delivered.length, 2, "a visible unrelated saved session permits a Team notification");
  assert.deepEqual(f.delivered[1], { title: "Pi Chat Teams", body: "Action needed", tag: "pi-chat-team-action-saved-session" });
  f.$("back-to-live").click();
  assert.equal(f.$("chat-input").readOnly, false);
  f.setVisibility("hidden");
  f.$("team-notifications-toggle").click();
  await f.nextPoll();
  assert.equal(f.delivered.length, 2, "disabled keys are consumed");
  await f.enable();
  await f.nextPoll();
  assert.equal(f.delivered.length, 2, "a key first seen while disabled is never replayed");
});

test("Teams notifications baseline initial state and deduplicate across reconnect", async (t) => {
  let seq = [notice("action", "unchanged"), { ...response(), teamNotice: null }, new Error("temporary disconnect"),
    notice("action", "unchanged"), { ...response(), teamNotice: null }];
  const unchanged = await pageFixture(t, { permission: "granted", visibility: "hidden", initial: notice("action", "unchanged"), onPoll: () => seq.shift() });
  assert.deepEqual(unchanged.delivered, [], "initial state is silently baselined before opt-in");
  await unchanged.enable();
  const unchangedPolls = seq.length;
  for (let i = 0; i < unchangedPolls; i++) await unchanged.nextPoll();
  assert.equal(seq.length, 0, "the complete unchanged-notice recovery script was consumed");
  assert.deepEqual(unchanged.delivered, [], "replay, empty current notice, transient failure, and resolved recovery do not alert");

  let recover = [new Error("temporary disconnect"), notice("result", "new-on-recovery"), notice("action", "initial-key"), notice("result", "new-on-recovery")];
  const fresh = await pageFixture(t, { permission: "granted", visibility: "hidden", initial: notice("action", "initial-key"), onPoll: () => recover.shift() });
  await fresh.enable();
  const recoveryPolls = recover.length;
  for (let i = 0; i < recoveryPolls; i++) await fresh.nextPoll();
  assert.equal(recover.length, 0, "the full new-notice and out-of-order replay script was consumed");
  assert.deepEqual(fresh.delivered.map(({ body }) => body), ["Result ready"], "a new actionable current key first observed after recovery alerts once; out-of-order replay does not");
});

test("Teams notification failures and legacy responses leave polling usable", async (t) => {
  let revision = 0, phase = "active", issue = "Before polling";
  const chatUpdates = ["After constructor failure", "After legacy response", "After replayed key", "After later notification"];
  const fixture = await pageFixture(t, { permission: "granted", visibility: "hidden",
    onPoll: (poll) => {
      if (poll === 1) fixture.setThrowing(true);
      if (poll === 2) fixture.setThrowing(false);
      revision++;
      issue = `Team status ${poll}`;
      const message = chatUpdates.shift();
      const base = response({ cursor: `cursor-${poll}`, messages: [{ id: `message-${poll}`, role: "assistant", ...renderMarkdown(message) }], teamPolling: { revision, active: true } });
      if (poll === 1) return { ...base, teamNotice: { kind: "action", key: "throwing-key" } };
      if (poll === 2) return base; // Legacy response omits teamNotice.
      if (poll === 3) return { ...base, teamNotice: { kind: "action", key: "throwing-key" } };
      return { ...base, teamNotice: { kind: "result", key: `later-${poll}` } };
    }, onTeam: () => teamState({ phase, revision, issue }) });
  await fixture.enable();
  assert.equal(fixture.permissionRequests(), 0, "grant does not trigger a prompt");
  await fixture.nextPoll();
  assert.equal(fixture.constructorAttempts(), 1, "the throwing native constructor was attempted once");
  assert.match(fixture.$("response").textContent, /After constructor failure/);
  await until(() => /Team status 1/.test(fixture.$("team-status").textContent), "Teams panel refreshed independently of failed delivery");
  await fixture.nextPoll();
  assert.equal(fixture.constructorAttempts(), 1, "legacy response did not trigger another constructor");
  assert.match(fixture.$("response").textContent, /After legacy response/, "legacy poll still updates chat");
  await until(() => /Team status 2/.test(fixture.$("team-status").textContent), "Teams remains usable after a legacy response");
  await fixture.nextPoll();
  assert.equal(fixture.constructorAttempts(), 1, "replaying a failed key does not retry the constructor");
  assert.match(fixture.$("response").textContent, /After replayed key/);
  await fixture.nextPoll();
  assert.equal(fixture.constructorAttempts(), 2, "a later distinct eligible key is attempted");
  assert.deepEqual(fixture.delivered.map(({ title, body, tag }) => ({ title, body, tag })), [
    { title: "Pi Chat Teams", body: "Result ready", tag: "pi-chat-team-result-later-4" },
  ]);
  assert.match(fixture.$("response").textContent, /After later notification/);
});
