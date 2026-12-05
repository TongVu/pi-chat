import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";
import { JSDOM } from "jsdom";
import { startChatPage } from "../web/app.js";

const companionSource = await readFile(new URL("../web/team-notification-companion.js", import.meta.url), "utf8");
const chatSource = await readFile(new URL("../web/chat/team.js", import.meta.url), "utf8");
const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const logo = await readFile(new URL("../web/logo.png", import.meta.url));
const tooltips = new Script(await readFile(new URL("../web/tooltips.js", import.meta.url), "utf8"), { filename: "web/tooltips.js" });
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(predicate, message) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise((resolve) => setTimeout(resolve, 20)); }
  assert.ok(predicate(), message);
}
const notifyOrigin = "http://127.0.0.1:49173";
const ticket = "signed-bootstrap-ticket";
const response = (overrides = {}) => ({ mode: "chat", protocol: 2, cursor: "initial", messages: [], busy: false, team: true, teamPolling: { revision: 0, active: false }, ...overrides });
const json = (data) => ({ ok: true, json: async () => data });
const preference = (session) => (session === "a" ? "a" : session === "b" ? "b" : "c").repeat(64);

async function integratedPage(t, { session = "a", permissionState = { value: "granted" }, popupBlocked = false, initial = response(), onPoll = () => response(), visibility = "hidden", sharedStorage = new Map(), legacyOptIn = false, savedSessions = false } = {}) {
  const dom = new JSDOM(html, { url: `http://127.0.0.1:${43000 + session.charCodeAt(0)}/?tab=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa#test-token`, runScripts: "outside-only" });
  const { window } = dom;
  if (legacyOptIn) window.localStorage.setItem("pi-chat:team-desktop-notifications", "on");
  t.after(() => { for (const popup of popups) popup.close(); window.close(); });
  let shown = visibility;
  Object.defineProperty(window.document, "visibilityState", { configurable: true, get: () => shown });
  window.Range.prototype.getBoundingClientRect = () => ({ left: 100, top: 150, bottom: 170 });
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new window.Event("close")); };
  const timers = new Map(); let timerId = 0;
  window.setTimeout = (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; };
  window.clearTimeout = (id) => timers.delete(id);
  let chatPermissionRequests = 0, chatConstructors = 0, popupOpens = 0, polls = 0, teamReads = 0, attachmentCounter = 0;
  let throwOnNotification = false, companionConstructors = 0;
  window.Notification = class {
    static get permission() { return "default"; }
    static requestPermission() { chatPermissionRequests++; return Promise.resolve("granted"); }
    constructor() { chatConstructors++; }
  };
  const deliveries = [], permissionRequests = [], tickets = new Map(), popups = [], outbound = [];
  const teamData = () => {
    const attachment = (++attachmentCounter).toString(16).padStart(36, "0");
    const ticket = `signed-${session}-${attachment}`;
    const claims = { v: 1, origin: new URL(window.location.href).origin, attachment, preference: preference(session), expires: Date.now() + 60_000 };
    tickets.set(ticket, claims);
    return { available: true, origin: notifyOrigin, ticket, attachment, preference: preference(session) };
  };
  function makePopup() {
    let childDom, childWindow, currentUrl = "about:blank", closed = false;
    const popup = {
      get closed() { return closed; },
      location: { get href() { return currentUrl; }, replace: (url) => replaceDocument(url) },
      postMessage(data, targetOrigin) {
        outbound.push({ data, targetOrigin });
        if (closed || !childWindow || targetOrigin !== notifyOrigin) return;
        childWindow.dispatchEvent(new childWindow.MessageEvent("message", { data, origin: new URL(window.location.href).origin, source: openerProxy }));
      },
      close() { closed = true; childDom?.window.close(); },
      get document() { return childWindow?.document; },
      get originPermissionRequests() { return permissionRequests.length; },
      get delivered() { return deliveries; },
      get outbound() { return outbound; },
      get sessionEnabled() { return sharedStorage.get(`${preference(session)}:pi-chat:team-notifications:v1:${preference(session)}`) === "on"; },
      get currentUrl() { return currentUrl; },
    };
    const openerProxy = { postMessage(data, targetOrigin) {
      if (closed || targetOrigin !== new URL(window.location.href).origin) return;
      window.dispatchEvent(new window.MessageEvent("message", { data, origin: notifyOrigin, source: popup }));
    } };
    function replaceDocument(url) {
      if (closed) return;
      childDom?.window.close();
      currentUrl = url;
      childDom = new JSDOM(`<!doctype html><p id="status"></p><button id="enable">Enable desktop notifications</button>`, { url, runScripts: "outside-only" });
      childWindow = childDom.window;
      Object.defineProperty(childWindow, "opener", { value: openerProxy });
      const sessionStore = {
        getItem(key) { const value = sharedStorage.get(`${preference(session)}:${key}`); return value === undefined ? null : value; },
        setItem(key, value) { sharedStorage.set(`${preference(session)}:${key}`, String(value)); },
      };
      Object.defineProperty(childWindow, "localStorage", { value: sessionStore });
      childWindow.Notification = class {
        static get permission() { return permissionState.value; }
        static requestPermission() { permissionRequests.push(new URL(childWindow.location.href).origin); permissionState.value = "granted"; return Promise.resolve("granted"); }
        constructor(title, options) {
          companionConstructors++;
          if (throwOnNotification) throw new Error("notification constructor failed");
          deliveries.push({ origin: new URL(childWindow.location.href).origin, title, ...options });
        }
      };
      childWindow.fetch = async (path, options = {}) => {
        assert.equal(path, "/attach");
        assert.equal(options.credentials, "omit");
        const body = JSON.parse(options.body), claims = tickets.get(body.ticket);
        if (!claims || claims.attachment !== body.attachment || claims.origin !== body.chatOrigin) return { ok: false, json: async () => ({ error: "Invalid ticket" }) };
        return json(claims);
      };
      childWindow.eval(companionSource);
    }
    return popup;
  }
  window.open = (url, name) => {
    popupOpens++;
    if (popupBlocked) return null;
    assert.equal(url, "about:blank", "the click reserves a named blank before asynchronous credential fetch");
    const popup = makePopup(); popup.name = name; popups.push(popup); return popup;
  };
  window.fetch = async (path, options = {}) => {
    if (path === "/logo.png") return { ok: true, arrayBuffer: async () => logo };
    assert.equal(options.headers?.Authorization, "Bearer test-token", `authenticated request ${path}`);
    if (path === "/api/response" || path.startsWith("/api/response?")) {
      const index = polls++;
      if (index === 0) return json(initial);
      const result = onPoll(index);
      if (result instanceof Error) throw result;
      return json(result);
    }
    if (path.startsWith("/api/team")) {
      teamReads++;
      return json({ phase: "idle", revision: 0, roles: [], messages: [], notifications: teamData() });
    }
    if (path === "/api/sessions") return json({ current: { id: session, cwd: "/project", name: session }, sessions: savedSessions ? [{ id: "saved", cwd: "/project", name: "Saved session" }] : [], canOpen: false });
    if (path.startsWith("/api/session?")) return json({ messages: [{ id: "saved-reply", role: "assistant", text: "Saved transcript" }] });
    if (path === "/api/activity") return json({ sessions: [] });
    if (path === "/api/close") return json({});
    if (path.startsWith("/api/session?")) return json({ messages: [] });
    throw new Error(`Unexpected fetch ${path}`);
  };
  tooltips.runInContext(dom.getInternalVMContext());
  await startChatPage(window, { tooltipFactory: window.createTooltips, loadNotes: async () => undefined });
  const $ = (id) => window.document.getElementById(id);
  await until(() => !$('team-view-toggle').hidden, "actual Team control mounted");
  const nextPoll = async () => {
    const entry = [...timers].find(([, item]) => item.delay === 0 || item.delay >= 1000);
    assert.ok(entry, "scheduled authenticated poll exists");
    timers.delete(entry[0]);
    await entry[1].fn();
    await tick();
  };
  return {
    window, $, popups, deliveries, permissionRequests, nextPoll, outbound,
    setPermission(value) { permissionState.value = value; },
    setThrowing(value) { throwOnNotification = value; },
    get companionConstructors() { return companionConstructors; },
    connect: async () => { $("team-notifications-toggle").click(); await until(() => popups.some((popup) => popup.currentUrl !== "about:blank") || /Popup blocked|unavailable/i.test($("team-notifications-status").textContent), "connect attempt resolved"); },
    setVisibility(value) { shown = value; window.document.dispatchEvent(new window.Event("visibilitychange")); },
    get popupOpens() { return popupOpens; }, get chatPermissionRequests() { return chatPermissionRequests; }, get chatConstructors() { return chatConstructors; }, get teamReads() { return teamReads; },
  };
}

test("Integrated Team controls reserve, attach, reuse grant, replace, and isolate session notifications", async (t) => {
  assert.doesNotMatch(chatSource, /Notification\.requestPermission/);
  const permission = { value: "default" }, storage = new Map();
  let notices = [response({ teamNotice: { kind: "result", key: "new-hidden" } }), response({ teamNotice: { kind: "result", key: "new-hidden" } }), new Error("temporary poll disconnect"), response({ teamNotice: { kind: "action", key: "while-detached" } }), response({ teamNotice: { kind: "result", key: "after-reconnect" } })];
  const a = await integratedPage(t, { session: "a", permissionState: permission, sharedStorage: storage, initial: response({ teamNotice: { kind: "action", key: "baseline" } }), onPoll: () => notices.shift() });
  await a.connect();
  const popupA = a.popups[0];
  await until(() => popupA.document?.getElementById("status").textContent.includes("Connected"), "A attachment validated and connected");
  assert.equal(a.chatPermissionRequests, 0, "chat origin never requests permission");
  popupA.document.getElementById("enable").click();
  assert.deepEqual(a.permissionRequests, [notifyOrigin], "the notification-origin Enable click requests permission once");
  assert.equal(a.chatConstructors, 0, "chat-origin Notification constructor is never used");
  await until(() => a.$("team-notifications-toggle").getAttribute("aria-pressed") === "true", "Team control receives companion opt-in");
  a.setVisibility("hidden"); await a.nextPoll(); await a.nextPoll();
  assert.equal(a.deliveries.length, 1, "hidden actionable result delivered once");
  assert.equal(a.deliveries[0].origin, notifyOrigin, "notification constructor runs on the shared site");
  const noticeMessage = a.outbound.find(({ data }) => data.type === "pi-chat-team-notice")?.data;
  assert.ok(noticeMessage, "eligible notice is sent to the companion");
  assert.doesNotMatch(noticeMessage.tag, /new-hidden/, "the raw server notice key is never sent to the companion");
  assert.match(noticeMessage.tag, /^[a-f0-9]{64}:[a-f0-9]{32}$/, "notice tags contain only the opaque session key and a random token");
  assert.match(a.deliveries[0].tag, /^pi-chat-team-[a-f0-9]{64}:[a-f0-9]{32}$/);

  const b = await integratedPage(t, { session: "b", permissionState: permission, sharedStorage: storage });
  await b.connect();
  const popupB = b.popups[0];
  await until(() => popupB.document?.getElementById("status").textContent.includes("Connected"), "B attachment validated and connected");
  assert.equal(popupB.document.getElementById("enable").getAttribute("aria-pressed"), "false", "new session is off despite shared grant");
  popupB.document.getElementById("enable").click(); await tick();
  assert.equal(b.permissionRequests.length, 0, "enabling B with granted permission does not prompt");
  assert.equal(a.permissionRequests.length, 1);
  popupA.document.getElementById("enable").click(); await tick();
  assert.equal(popupA.sessionEnabled, false, "disable A changes only A");
  assert.equal(popupB.sessionEnabled, true, "B remains enabled");

  // A real poll failure sends disconnect; stale messages from that document cannot re-enable it.
  await a.nextPoll();
  assert.match(a.$("team-notifications-status").textContent, /disconnected/i);
  popupA.document.getElementById("enable").click();
  assert.equal(popupA.sessionEnabled, false, "disconnected companion cannot opt in from its old document");
  await a.nextPoll();
  await until(() => popupA.document?.getElementById("status").textContent.includes("Reconnected"), "existing companion reattaches with a fresh ticket after poll recovery");
  assert.equal(a.$("team-notifications-toggle").getAttribute("aria-pressed"), "false", "reconnect restores A's off preference");
  assert.equal(a.permissionRequests.length, 1, "reconnection never repeats permission prompt");
  await a.nextPoll();
  assert.equal(a.deliveries.length, 1, "a disabled session stays quiet after reconnect; consumed notices do not replay");

  // A closed companion can be explicitly reconnected. New authenticated credentials replace the document,
  // while the companion-origin session choice remains independently stored.
  const priorAttachment = new URL(popupB.currentUrl).searchParams.get("attachment");
  popupB.close(); b.window.dispatchEvent(new b.window.Event("focus"));
  await b.connect();
  const replacement = b.popups.at(-1);
  await until(() => replacement.document?.getElementById("status").textContent.includes("Connected"), "replacement companion document attaches");
  assert.notEqual(replacement.currentUrl, popupB.currentUrl);
  assert.notEqual(new URL(replacement.currentUrl).searchParams.get("attachment"), priorAttachment, "reconnect uses a fresh signed attachment");
  assert.equal(replacement.originPermissionRequests, 0);
  assert.equal(replacement.sessionEnabled, true, "document replacement restores B's saved choice without prompting");
  assert.equal(b.permissionRequests.length, 0, "replacement does not repeat permission request");
});

async function companion({ session, permission, requestResult = "granted", requestPermission, storage = {} }) {
  const attachment = session === "a" ? "a".repeat(36) : session === "b" ? "b".repeat(36) : "c".repeat(36);
  const ticket = `signed-bootstrap-${session}`;
  const dom = new JSDOM(`<!doctype html><p id="status"></p><button id="enable">Enable</button>`, {
    url: `${notifyOrigin}/?ticket=${ticket}&attachment=${attachment}&chatOrigin=${encodeURIComponent("http://127.0.0.1:43111")}`,
    runScripts: "outside-only",
  });
  const { window } = dom;
  const saved = new Map(Object.entries(storage));
  Object.defineProperty(window, "localStorage", { value: {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, String(value)),
  } });
  const parentMessages = [];
  const opener = { postMessage: (data, targetOrigin) => parentMessages.push({ data, targetOrigin }) };
  Object.defineProperty(window, "opener", { value: opener });
  let currentPermission = permission, promptCalls = 0, validated = false, attachFetches = 0, holdNextAttach = false, heldResolve, heldStarted = false;
  const delivered = [];
  window.Notification = class {
    static get permission() { return currentPermission; }
    static requestPermission() { promptCalls++; if (requestPermission) return requestPermission(); currentPermission = requestResult; return Promise.resolve(requestResult); }
    constructor(title, options) { delivered.push({ title, ...options }); }
  };
  window.fetch = async (path, options) => {
    attachFetches++;
    assert.equal(path, "/attach");
    assert.equal(options.credentials, "omit");
    const body = JSON.parse(options.body);
    assert.deepEqual(Object.keys(body).sort(), ["attachment", "chatOrigin", "ticket"]);
    validated = true;
    if (holdNextAttach) {
      holdNextAttach = false;
      heldStarted = true;
      await new Promise((resolve) => { heldResolve = resolve; });
    }
    return { ok: true, json: async () => ({ v: 1, origin: body.chatOrigin, attachment: body.attachment, preference: preference(session), expires: Date.now() + 60_000 }) };
  };
  window.eval(companionSource);
  const attach = () => window.dispatchEvent(new window.MessageEvent("message", {
    origin: "http://127.0.0.1:43111", source: opener,
    data: { type: "pi-chat-notification-attach", attachment, preference: preference(session), ticket },
  }));
  for (let i = 0; i < 30 && !parentMessages.some(({ data }) => data.type === "pi-chat-notification-ready"); i++) await tick();
  assert.equal(validated, true, "the companion validates its short-lived bootstrap before attaching");
  assert.ok(parentMessages.some(({ data }) => data.type === "pi-chat-notification-ready"), "validated companion announces readiness");
  attach(); await tick();
  return {
    window, attachment, opener, saved, parentMessages, delivered,
    promptCalls: () => promptCalls,
    attachFetches: () => attachFetches,
    holdNextAttachment: () => { holdNextAttach = true; },
    attachmentStarted: () => heldStarted,
    resolveAttachment: () => heldResolve?.(),
    latestChallenge: () => [...parentMessages].reverse().find(({ data }) => data.type === "pi-chat-notification-ready")?.data.challenge,
    enable: () => window.document.getElementById("enable").click(),
    message(data, { origin = "http://127.0.0.1:43111", source = opener } = {}) {
      window.dispatchEvent(new window.MessageEvent("message", { data: { ...data, attachment: data.attachment ?? attachment }, origin, source }));
    },
    enabled() { return saved.get(`pi-chat:team-notifications:v1:${preference(session)}`) === "on"; },
    stored() { return Object.fromEntries(saved); },
    close() { window.close(); },
  };
}

test("Teams notification permission is requested only from Enable", async (t) => {
  assert.doesNotMatch(chatSource, /Notification\.requestPermission/);
  const first = await companion({ session: "a", permission: "default" });
  t.after(() => first.close());
  assert.equal(first.promptCalls(), 0, "attachment and mount do not prompt");
  first.enable();
  assert.equal(first.promptCalls(), 1, "the notification site's explicit Enable click requests once");
  await tick();
  assert.equal(first.enabled(), true);
  const dismissed = await companion({ session: "c", permission: "default", requestResult: "default" });
  t.after(() => dismissed.close());
  dismissed.enable(); await tick();
  assert.equal(dismissed.enabled(), false, "dismissal never opts the session in");
  assert.match(dismissed.window.document.getElementById("status").textContent, /not granted|stays off/i);
  const second = await companion({ session: "b", permission: "granted" });
  t.after(() => second.close());
  second.enable(); await tick();
  assert.equal(second.promptCalls(), 0, "the shared grant is reused without another prompt");
  assert.equal(second.enabled(), true);
  const denied = await companion({ session: "a", permission: "denied" });
  t.after(() => denied.close()); denied.enable(); await tick();
  assert.equal(denied.promptCalls(), 0); assert.equal(denied.enabled(), false);
  assert.match(denied.window.document.getElementById("status").textContent, /blocked|denied/i);
  const unsupported = await companion({ session: "a", permission: "default" });
  t.after(() => unsupported.close()); unsupported.window.Notification = undefined; unsupported.enable(); await tick();
  assert.equal(unsupported.promptCalls(), 0); assert.equal(unsupported.enabled(), false);
});

test("A late permission result cannot opt in a disconnected session", async (t) => {
  let settle;
  const f = await companion({ session: "a", permission: "default", requestPermission: () => new Promise((resolve) => { settle = resolve; }) });
  t.after(() => f.close());
  f.enable(); assert.equal(f.promptCalls(), 1);
  f.message({ type: "pi-chat-notification-disconnect" }); settle("granted"); await tick();
  assert.equal(f.enabled(), false, "disconnect invalidates the pending permission response");
});

test("Disconnect retires a nonce while its attachment validation is in flight", async (t) => {
  const f = await companion({ session: "a", permission: "granted", storage: { [`pi-chat:team-notifications:v1:${preference("a")}`]: "on" } });
  t.after(() => f.close());
  assert.equal(f.enabled(), true, "test begins with this session opted in");
  f.message({ type: "pi-chat-notification-disconnect" });
  const pendingAttachment = "d".repeat(36), challenge = f.latestChallenge();
  f.holdNextAttachment();
  f.message({ type: "pi-chat-notification-reattach", challenge, fromAttachment: f.attachment, ticket: "signed-pending", attachment: pendingAttachment, preference: preference("a"), chatOrigin: "http://127.0.0.1:43111" });
  await until(() => f.attachmentStarted(), "reattach validation is held in flight");
  f.message({ type: "pi-chat-notification-disconnect", attachment: pendingAttachment });
  f.resolveAttachment();
  await new Promise((resolve) => setTimeout(resolve, 0)); await tick();
  const accepted = f.parentMessages.some(({ data }) => data.type === "pi-chat-notification-state" && data.attachment === pendingAttachment && data.connected === true);
  assert.equal(accepted, false, "late validation cannot attach or publish state for the retired nonce");
  assert.equal(f.enabled(), true, "late validation cannot change the saved session preference");
  f.message({ type: "pi-chat-team-notice", attachment: pendingAttachment, kind: "result", tag: `${preference("a")}:${"f".repeat(32)}` });
  assert.equal(f.delivered.length, 0, "retired nonce cannot deliver a notification");
});

test("Teams notification opt-ins survive reload and reopen independently per session", async (t) => {
  const permission = { value: "granted" }, storage = new Map();
  const a = await integratedPage(t, { session: "a", permissionState: permission, sharedStorage: storage, legacyOptIn: true });
  const b = await integratedPage(t, { session: "b", permissionState: permission, sharedStorage: storage });
  await a.connect(); await b.connect();
  const popupA = a.popups[0], popupB = b.popups[0];
  await until(() => popupA.document?.getElementById("status").textContent.includes("Connected") && popupB.document?.getElementById("status").textContent.includes("Connected"), "both authenticated chats attach to the companion");
  assert.equal(popupA.document.getElementById("enable").getAttribute("aria-pressed"), "false", "legacy chat-origin opt-in does not count as consent");
  assert.equal(popupB.document.getElementById("enable").getAttribute("aria-pressed"), "false", "new session starts off");
  popupA.document.getElementById("enable").click(); popupB.document.getElementById("enable").click(); await tick();
  popupA.document.getElementById("enable").click(); await tick();
  assert.equal(popupA.sessionEnabled, false); assert.equal(popupB.sessionEnabled, true);
  popupA.close(); popupB.close();

  // Reopen authenticated /chat documents, explicitly reconnect, and read each session's choice from the companion origin.
  const aReopen = await integratedPage(t, { session: "a", permissionState: permission, sharedStorage: storage, onPoll: () => response({ teamNotice: { kind: "result", key: "reopened-result-a" } }) });
  const bReopen = await integratedPage(t, { session: "b", permissionState: permission, sharedStorage: storage, onPoll: () => response({ teamNotice: { kind: "result", key: "reopened-result-b" } }) });
  await aReopen.connect(); await bReopen.connect();
  const popupAReload = aReopen.popups[0], popupBReopen = bReopen.popups[0];
  await until(() => popupAReload.document?.getElementById("status").textContent.includes("Connected") && popupBReopen.document?.getElementById("status").textContent.includes("Connected"), "reopened chats explicitly reconnect");
  assert.equal(popupAReload.sessionEnabled, false, "A remains off after reopening");
  assert.equal(popupBReopen.sessionEnabled, true, "B remains on after reopening");
  assert.equal(aReopen.permissionRequests.length + bReopen.permissionRequests.length, 0, "reopening does not prompt for the shared grant");
  await aReopen.nextPoll(); await bReopen.nextPoll();
  assert.equal(aReopen.deliveries.length, 0, "reopened disabled A stays quiet");
  assert.equal(bReopen.deliveries.length, 1, "reopened enabled B receives an eligible new event");
  assert.equal(bReopen.deliveries[0].origin, notifyOrigin);

  const fresh = await integratedPage(t, { session: "c", permissionState: permission, sharedStorage: storage });
  await fresh.connect();
  const popupFresh = fresh.popups[0];
  await until(() => popupFresh.document?.getElementById("status").textContent.includes("Connected"), "third authenticated session attaches");
  assert.equal(popupFresh.sessionEnabled, false, "a fresh session remains off");
  assert.equal(fresh.permissionRequests.length, 0);
});

test("Only a valid live chat attachment can control its notification session", async (t) => {
  const f = await companion({ session: "a", permission: "granted" });
  t.after(() => f.close());
  f.message({ type: "pi-chat-notification-choice", enabled: true }, { origin: "http://localhost" });
  f.message({ type: "pi-chat-notification-choice", enabled: true }, { source: {} }); await tick();
  assert.equal(f.enabled(), false, "foreign origins and window references cannot opt in");
  f.enable(); await tick(); assert.equal(f.enabled(), true);
  f.message({ type: "pi-chat-team-notice", kind: "result", tag: `${preference("a")}:${"e".repeat(32)}`, privateText: "raw-server-key-must-not-leak" }); await tick();
  assert.deepEqual(f.delivered, [{ title: "Pi Chat Teams", body: "Result ready", tag: `pi-chat-team-${preference("a")}:${"e".repeat(32)}` }]);
  assert.doesNotMatch(f.delivered[0].tag, /raw-server-key|safe-key/);
  const staleChallenge = f.latestChallenge(), fetchesBeforeDisconnect = f.attachFetches();
  f.message({ type: "pi-chat-notification-disconnect" });
  f.message({ type: "pi-chat-notification-reattach", challenge: staleChallenge, fromAttachment: f.attachment, ticket: "old-ticket", attachment: "d".repeat(36), preference: preference("a"), chatOrigin: "http://127.0.0.1:43111" });
  f.message({ type: "pi-chat-notification-attach", ticket, preference: preference("a") });
  assert.equal(f.attachFetches(), fetchesBeforeDisconnect, "stale reattach challenge is rejected before credential validation");
  f.message({ type: "pi-chat-notification-choice", enabled: false });
  f.message({ type: "pi-chat-team-notice", kind: "action", tag: `${preference("a")}:late` }); await tick();
  assert.equal(f.enabled(), true, "old handshake cannot undo disconnect or change saved consent");
  assert.equal(f.delivered.length, 1, "detached companion ignores notices");
});

test("Notification companion preserves Teams delivery and deduplication behavior", async (t) => {
  const permission = { value: "default" };
  const notices = [
    response({ teamNotice: { kind: "action", key: "visible-live" } }),
    response({ teamNotice: { kind: "action", key: "visible-live" } }),
    response({ teamNotice: { kind: "result", key: "constructor-failure" } }),
    response({ teamNotice: { kind: "action", key: "permission-revoked" } }),
    response({ teamNotice: { kind: "result", key: "saved-session" } }),
    response({ teamNotice: { kind: "action", key: "disabled-session" } }),
    response({ teamNotice: { kind: "result", key: "saved-session" } }),
  ];
  const f = await integratedPage(t, { permissionState: permission, visibility: "visible", savedSessions: true,
    initial: response({ teamNotice: { kind: "action", key: "initial-baseline" } }), onPoll: () => notices.shift() });
  await f.connect();
  const popup = f.popups[0];
  await until(() => popup.document?.getElementById("status").textContent.includes("Connected"), "actual companion attachment connected");
  popup.document.getElementById("enable").click();
  await until(() => f.$("team-notifications-toggle").getAttribute("aria-pressed") === "true", "explicit Enable opted in this session");
  assert.equal(f.permissionRequests.length, 1, "only the explicit companion Enable gesture requests permission");
  assert.equal(f.chatPermissionRequests, 0, "chat origin never requests permission");

  await f.nextPoll(); // visible live event is consumed without delivery
  f.setVisibility("hidden");
  await f.nextPoll(); // same event after hiding does not replay
  assert.equal(f.deliveries.length, 0);

  f.setThrowing(true);
  await f.nextPoll();
  assert.equal(f.companionConstructors, 1, "the receiver attempted the eligible constructor exactly once");
  assert.equal(f.deliveries.length, 0, "a throwing native constructor is consumed once");
  assert.ok(f.$("team-status"), "Team status remains mounted after constructor failure");
  f.setThrowing(false);

  f.setPermission("denied");
  await f.nextPoll();
  assert.equal(f.companionConstructors, 1, "revoked permission prevents construction");
  f.setPermission("granted");
  f.setVisibility("visible");
  f.$("explorer-toggle").click();
  await tick();
  const saved = [...f.window.document.querySelectorAll(".session-open")].find((button) => button.textContent.includes("Saved session"));
  assert.ok(saved, "actual saved session appears in explorer");
  saved.click();
  await until(() => f.$("chat-input").readOnly, "saved session is the visible view");
  await f.nextPoll();
  assert.equal(f.deliveries.length, 1, "eligible notice alerts from a visible unrelated saved view");
  assert.equal(f.deliveries[0].origin, notifyOrigin);
  assert.equal(f.deliveries[0].title, "Pi Chat Teams");
  assert.equal(f.deliveries[0].body, "Result ready");
  assert.match(f.deliveries[0].tag, new RegExp(`^pi-chat-team-${preference("a")}:[a-f0-9]{32}$`));
  assert.doesNotMatch(f.deliveries[0].tag, /saved-session|permission-revoked/);

  f.$("back-to-live").click();
  await tick();
  f.setVisibility("hidden");
  f.$("team-notifications-toggle").click();
  await until(() => f.$("team-notifications-toggle").getAttribute("aria-pressed") === "false", "Disable reaches this companion session");
  await f.nextPoll();
  assert.equal(f.deliveries.length, 1, "disabled event is consumed without delivery");
  await f.nextPoll();
  assert.equal(f.deliveries.length, 1, "replayed delivered key is deduplicated");
});

test("Blocked notification popup reports failure without changing Team availability", async (t) => {
  const f = await integratedPage(t, { popupBlocked: true });
  await f.connect();
  assert.match(f.$("team-notifications-status").textContent, /popup blocked/i);
  assert.ok(f.$("team-status"), "Team UI remains available when popup is blocked");
  assert.equal(f.permissionRequests.length, 0);
});
