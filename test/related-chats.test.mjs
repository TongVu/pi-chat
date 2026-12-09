import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createContinuationSource, joinContinuation, listContinuationEdges, persistEmptyContinuation, verifyMainCheckout } from "../src/chat-continuation.ts";
import { listPiSessions, readPiSession } from "../src/session-explorer.ts";
import { registerChatExtension } from "../src/index.ts";
import { AUTO_CHAT_SESSION, CONTINUATION_TARGET_PREFIX, terminalNewArgs } from "../src/resume-chat.ts";
import { startChatServer } from "../src/server.ts";

const git = (cwd, ...args) => {
  // Disposable Main checkouts must not inherit caller Git overrides/configuration.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return promisify(execFile)("git", ["-C", cwd, ...args], { env });
};
const pause = () => Promise.withResolvers();
const marker = "  Fictional handoff: inspect the violet compass.\nKeep the launch unsent.\n\n";
const row = (manager) => ({ id: manager.getSessionId(), cwd: manager.getCwd(), path: manager.getSessionFile(), name: manager.getSessionName(), sessionDir: manager.getSessionDir() });

function browserClient(link, close) {
  const url = new URL(link);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  const request = (path, body, extra = {}) => fetch(new URL(path, url), {
    method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body), headers: { ...headers, ...extra },
  });
  const json = async (...args) => {
    const response = await request(...args);
    const data = await response.json();
    assert.ok(response.ok, `${response.status} ${data.error ?? ""}`);
    return data;
  };
  return { close, url, headers, request, json };
}

async function bootDestination(t, manager, agentDir, launchId) {
  const cwd = manager.getCwd();
  const faux = fauxProvider({ provider: "pi-chat-continuation-test", models: [{ id: "offline" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
  modelRuntime.registerNativeProvider(faux.provider);
  const model = faux.getModel();
  const settingsManager = SettingsManager.inMemory({ defaultProvider: model.provider, defaultModel: model.id });
  let href, extensionManager, reason;
  const errors = [];
  const notices = [];
  const resources = new DefaultResourceLoader({ cwd, agentDir, settingsManager, extensionFactories: [(pi) => {
    pi.on("session_start", (event, ctx) => { extensionManager = ctx.sessionManager; reason = event.reason; });
    registerChatExtension(pi, async (link) => { href = link; });
  }] });
  await resources.reload();
  assert.deepEqual(resources.getExtensions().errors, []);
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime, model, settingsManager,
    resourceLoader: resources, sessionManager: manager, noTools: true });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
    finally { session.dispose(); }
  };
  t.after(close);
  const prior = process.env[AUTO_CHAT_SESSION];
  process.env[AUTO_CHAT_SESSION] = CONTINUATION_TARGET_PREFIX + launchId;
  try {
    await session.bindExtensions({ mode: "tui", onError: (error) => errors.push(error), uiContext: {
      notify: (message) => notices.push(message), setStatus() {},
    } });
    assert.equal(process.env[AUTO_CHAT_SESSION], undefined, "the actual startup handler consumed the launch ID");
  } finally {
    if (prior === undefined) delete process.env[AUTO_CHAT_SESSION];
    else process.env[AUTO_CHAT_SESSION] = prior;
  }
  assert.equal(reason, "startup");
  assert.deepEqual(errors, []);
  assert.equal(faux.state.callCount, 0, "startup never starts an agent turn");
  return { browser: href && browserClient(href, close), notices, extensionManager, close };
}

async function waitFor(fn) {
  for (let i = 0; i < 200; i++) {
    const value = await fn();
    if (value) return value;
    await delay(10);
  }
  assert.fail("Timed out waiting for the continuation fixture");
}

async function fixture(t, { launchResult = async () => {}, ...clock } = {}) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "pi-related-test-"));
  const agentDir = join(dir, "agent");
  const sessions = join(dir, "Custom session store's directory");
  const root = join(agentDir, "pi-chat", "continuations");
  const teams = join(agentDir, "pi-chat-teams");
  const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = priorAgentDir;
  });
  const main = join(dir, "Main checkout");
  const worktree = join(teams, "fictional-task", "workspace");
  await mkdir(main);
  await mkdir(join(teams, "fictional-task"), { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));
  await git(main, "init", "-q");
  await git(main, "-c", "user.name=Fictional", "-c", "user.email=fictional@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "test: seed fixture Main checkout");
  await git(main, "worktree", "add", "-q", "--detach", worktree, "HEAD");
  const source = SessionManager.create(main, sessions);
  source.appendMessage({ role: "user", content: "Existing Main conversation", timestamp: Date.now() });
  source.appendSessionInfo("Original chat");
  const unrelated = SessionManager.create(main, sessions);
  unrelated.appendMessage({ role: "user", content: "Same checkout, unrelated chat", timestamp: Date.now() });
  unrelated.appendSessionInfo("Original chat decoy");
  const launched = [];
  async function listen(manager, options = {}) {
    const listener = await startChatServer({ chat: {
      getSessionId: () => manager.getSessionId(), getBranch: () => manager.getBranch(), isIdle: () => true,
      team: { dashboardStatus: manager === source ? "blocked" : undefined },
      explorer: {
        current: () => row(manager), list: () => listPiSessions(manager.getSessionDir()), read: readPiSession,
        related: { edges: (id) => listContinuationEdges(root, id) },
      }, ...options,
    }, closeTeamOnClose: false });
    t.after(listener.close);
    return browserClient(listener.url, listener.close);
  }
  function coordinator(cwd = main, manager = source) {
    return createContinuationSource({ root, ...clock, current: () => row(manager), project: () => verifyMainCheckout(cwd, teams), launch: async (directory, token, store) => {
      launched.push({ directory, token, store });
      return launchResult();
    } });
  }
  const host = await listen(source, { continuation: coordinator() });
  const id = source.getSessionId();
  const context = (entry = host) => entry.json(`/api/continuation?id=${id}`);
  const attempt = async (extra = {}) => ({ id, attemptId: randomUUID(), action: "start", text: marker, ...await context(), ...extra });
  const action = ({ id, attemptId }, next, entry = host) => entry.json("/api/continuation", { id, attemptId, action: next });
  async function connect(launchIndex = 0) {
    const { directory, token, store } = await waitFor(() => launched[launchIndex]);
    const fresh = SessionManager.create(directory, store);
    const destination = await joinContinuation(root, token, fresh.getCwd(), fresh.getSessionDir(), () => persistEmptyContinuation(fresh));
    return { fresh, destination, browser: await listen(fresh, { continuationDestination: destination }) };
  }
  return { agentDir, main, worktree, root, teams, sessions, source, host, id, launched, attempt, action, listen, coordinator, connect };
}

test("Continuation requires confirmed text and a verified Main checkout", async (t) => {
  const f = await fixture(t);
  const start = await f.attempt();
  assert.equal(start.directory, f.main);
  assert.notEqual(start.directory, f.worktree);
  await assert.rejects(verifyMainCheckout(f.worktree, f.teams), /Main project checkout/);
  await assert.rejects(verifyMainCheckout(join(f.main, "missing"), f.teams), /Main project checkout/);
  const wrongHost = await f.listen(f.source, { continuation: f.coordinator(f.worktree) });
  assert.equal((await wrongHost.request(`/api/continuation?id=${f.id}`)).status, 400);
  assert.equal((await f.host.request("/api/continuation?id=saved-view-id")).status, 400);
  for (const text of [undefined, "", "   \n\t", "x".repeat(32 * 1024 + 1)]) {
    assert.equal((await f.host.request("/api/continuation", { ...start, text })).status, 400);
  }
  const bad = await f.attempt({ projectKey: "stale-confirmation" });
  await f.host.json("/api/continuation", bad);
  assert.match((await waitFor(async () => { const result = await f.action(bad, "status"); return result.state !== "pending" && result; })).error, /Main directory changed/);
  const missing = await f.attempt();
  const moved = `${f.main}-moved`;
  await rename(f.main, moved);
  try {
    await f.host.json("/api/continuation", missing);
    assert.match((await waitFor(async () => { const result = await f.action(missing, "status"); return result.state !== "pending" && result; })).error, /Main project checkout/);
  } finally { await rename(moved, f.main); }
  const outsideStore = SessionManager.open(f.source.getSessionFile(), join(f.agentDir, "other-store"));
  const mismatched = await f.listen(outsideStore, { continuation: f.coordinator(f.main, outsideStore) });
  const context = await mismatched.request(`/api/continuation?id=${f.id}`);
  assert.equal(context.status, 400);
  assert.match((await context.json()).error, /original writable --session-dir/);
  assert.deepEqual(f.launched, []);
  await f.host.json("/api/continuation", start);
  const { directory, token, store } = await waitFor(() => f.launched[0]);
  assert.equal(directory, f.main);
  assert.equal(store, f.sessions);
  const args = terminalNewArgs(directory, "/fictional/pi", "/fictional/index.ts", f.root, token, store).join(" ");
  assert.match(args, new RegExp(`PI_ANNOTATE_AUTO_CHAT_SESSION=continue:${token}`));
  assert.match(args, /'--session-dir' .*Custom session store/);
  assert.doesNotMatch(args, /'--session'|'--fork'|violet compass/);
});

test("Acknowledged empty sessions reopen with one durable bidirectional handoff", { timeout: 15000 }, async (t) => {
  const launcher = pause();
  const f = await fixture(t, { launchResult: () => launcher.promise });
  assert.ok(!(await listPiSessions()).some(({ id }) => id === f.id), "the custom source is absent from the real default discovery");
  assert.ok((await listPiSessions(f.sessions)).some(({ id }) => id === f.id));
  const start = await f.attempt();
  const initialSource = await readFile(f.source.getSessionFile(), "utf8");
  assert.equal((await f.host.json("/api/continuation", start)).state, "pending");
  const { directory, token, store } = await waitFor(() => f.launched[0]);
  assert.equal(store, f.sessions, "fresh launch inherits the verified custom store");
  const wrongStore = SessionManager.create(directory);
  assert.notEqual(wrongStore.getSessionDir(), store);
  const refused = await bootDestination(t, wrongStore, f.agentDir, token);
  assert.equal(refused.browser, undefined, "the actual startup refuses a manager in the default, mismatched store");
  assert.match(refused.notices.join("\n"), /No continuation was confirmed/);
  await assert.rejects(stat(wrongStore.getSessionFile()), { code: "ENOENT" });
  await refused.close();
  const fresh = SessionManager.create(directory, store);
  const readOnly = Object.fromEntries(["getHeader", "getEntries", "getCwd", "getSessionId", "getSessionFile", "getSessionDir"].map((key) => [key, fresh[key].bind(fresh)]));
  assert.throws(() => persistEmptyContinuation(readOnly), /Could not save a fresh, empty Pi session/);
  await assert.rejects(stat(fresh.getSessionFile()), { code: "ENOENT" });
  const { browser, extensionManager, notices } = await bootDestination(t, fresh, f.agentDir, token);
  assert.equal(typeof extensionManager?.setSessionFile, "function", "real Pi exposes the required runtime method through the extension context");
  assert.equal(extensionManager?.getSessionDir(), f.sessions);
  assert.ok(browser, notices.join("\n"));
  assert.equal((await browser.json("/api/response")).continuationDraft, true);
  assert.equal((await browser.json("/api/continuation/draft")).state, "pending");
  assert.deepEqual((await f.host.json("/api/related-chats")).continuedIn, []);
  assert.deepEqual((await browser.json("/api/related-chats")).continuedFrom, []);
  assert.notEqual(fresh.getSessionId(), f.id);
  assert.deepEqual((await readPiSession(row(fresh))).filter(({ type }) => type === "message"), []);
  launcher.resolve();
  const draft = await waitFor(async () => { const result = await browser.json("/api/continuation/draft"); return result.state === "draft" && result; });
  assert.equal(draft.text, marker);
  assert.deepEqual((await f.host.json("/api/related-chats")).continuedIn, []);
  assert.deepEqual(await browser.json("/api/continuation/draft", {}), { state: "complete", destinationId: fresh.getSessionId() });
  assert.equal((await f.action(start, "status")).state, "complete");
  const reopen = (manager) => {
    const reopened = SessionManager.open(manager.getSessionFile(), f.sessions);
    assert.equal(reopened.getSessionDir(), f.sessions, "reopened sessions remain in the original custom store");
    return reopened;
  };
  assert.equal(await readFile(f.source.getSessionFile(), "utf8"), initialSource);
  assert.equal(reopen(f.source).getSessionId(), f.id);
  assert.equal(reopen(fresh).getSessionId(), fresh.getSessionId());
  assert.deepEqual(reopen(fresh).getEntries().filter(({ type }) => type === "message"), []);
  f.host.close();
  await browser.close();
  const destination = reopen(fresh);
  const source = reopen(f.source);
  source.appendSessionInfo("Renamed original");
  destination.appendSessionInfo("Renamed follow-up");
  assert.equal(reopen(destination).getSessionName(), "Renamed follow-up", "first Pi append persists without a transcript message");
  assert.deepEqual((await readPiSession(row(destination))).filter(({ type }) => type === "message"), []);
  const original = await f.listen(source, { continuation: f.coordinator(f.main, source) });
  const following = await f.listen(destination);
  const outgoing = await original.json("/api/related-chats");
  assert.equal(outgoing.current.id, f.id);
  assert.deepEqual(outgoing.continuedFrom, []);
  // The reopened listeners supply edges only: missing presence providers must
  // leave both rows navigable and fall back to the saved-session status.
  assert.deepEqual(outgoing.continuedIn.map(({ id, name, canRead, status }) => [id, name, canRead, status]), [[destination.getSessionId(), "Renamed follow-up", true, "saved"]]);
  const incoming = await following.json("/api/related-chats");
  assert.deepEqual(incoming.continuedFrom.map(({ id, name, canRead, status }) => [id, name, canRead, status]), [[f.id, "Renamed original", true, "saved"]]);
  assert.deepEqual(incoming.continuedIn, []);
  assert.deepEqual(await original.json(`/api/session?id=${destination.getSessionId()}`), { messages: [] });
  assert.equal((await original.json(`/api/related-chats?id=${destination.getSessionId()}`)).current.id, destination.getSessionId());
  assert.match((await following.json(`/api/session?id=${f.id}`)).messages.map(({ text }) => text).join("\n"), /Existing Main conversation/);
  assert.equal((await following.json(`/api/related-chats?id=${f.id}`)).current.id, f.id);
  assert.deepEqual(await original.json("/api/continuation", start), { state: "pending" }, "restart resolves the durable receipt asynchronously");
  assert.deepEqual(await waitFor(async () => { const result = await f.action(start, "status", original); return result.state !== "pending" && result; }), { state: "complete", destinationId: destination.getSessionId() });
  assert.equal(f.launched.length, 1);
});

test("Failed and cancelled handoffs stay unlinked and ambiguous retries are idempotent", async (t) => {
  let now = Date.now();
  let outcome = false;
  const f = await fixture(t, { now: () => now, launchResult: async () => outcome });
  const rejected = await f.attempt();
  await f.host.json("/api/continuation", rejected);
  const final = (a) => waitFor(async () => { const result = await f.action(a, "status"); return result.state !== "pending" && result; });
  assert.match((await final(rejected)).error, /Check launch permissions/);
  assert.equal((await f.host.json("/api/continuation", rejected)).state, "failed");
  assert.equal(f.launched.length, 1);
  outcome = undefined;
  const cancelled = await f.attempt();
  await f.host.json("/api/continuation", cancelled);
  const { browser } = await f.connect(1);
  assert.equal((await browser.json("/api/continuation/draft")).text, marker);
  assert.equal((await f.action(cancelled, "cancel")).state, "cancelled");
  assert.equal((await browser.json("/api/continuation/draft", {})).state, "cancelled");
  const expired = await f.attempt();
  await f.host.json("/api/continuation", expired);
  const late = await f.connect(2);
  assert.deepEqual(await late.browser.json("/api/continuation/draft"), { state: "draft", text: marker });
  assert.deepEqual((await f.host.json("/api/related-chats")).continuedIn, [], "launcher acceptance and draft delivery alone do not create a link");
  now += 90_001;
  assert.equal((await final(expired)).state, "expired");
  assert.equal((await late.browser.json("/api/continuation/draft", {})).state, "expired");
  assert.deepEqual(await listContinuationEdges(f.root, f.id), []);
  const view = await f.host.json("/api/related-chats");
  assert.equal(view.current.status, "ready");
  assert.equal(view.current.teamStatus, "blocked");
  assert.deepEqual(view.continuedIn, []);
});

test("Handoff text stays out of launch metadata and is delivered only to its destination", async (t) => {
  const f = await fixture(t);
  const start = await f.attempt();
  assert.equal((await f.host.request("/api/continuation", start, { Authorization: "" })).status, 401);
  assert.equal((await f.host.request("/api/continuation", start, { Origin: "http://127.0.0.1:9" })).status, 403);
  assert.equal((await f.host.request("/api/continuation", start, { Origin: "" })).status, 403);
  assert.equal(f.launched.length, 0);
  await f.host.json("/api/continuation", start);
  const { browser, fresh } = await f.connect();
  const { token } = f.launched[0];
  assert.equal((await browser.request("/api/continuation/draft", undefined, { Authorization: f.host.headers.Authorization })).status, 401);
  assert.equal((await browser.request("/api/continuation/draft", undefined, { Origin: f.host.url.origin })).status, 403);
  assert.equal((await f.host.json("/api/continuation/draft")).state, "unavailable");
  assert.equal((await f.host.request("/api/continuation/bridge", { action: "draft", id: fresh.getSessionId(), proof: "9".repeat(64) }, { Authorization: `Bearer ${token}` })).status, 403);
  assert.equal((await browser.json("/api/continuation/draft")).text, marker);
  for (const file of await readdir(join(f.root, "launches"))) assert.doesNotMatch(await readFile(join(f.root, "launches", file), "utf8"), /violet compass/);
  const ack = await browser.json("/api/continuation/draft", {});
  assert.equal(ack.state, "complete");
  assert.equal((await browser.json("/api/continuation/draft")).text, undefined);
  for (const value of [String(f.host.url), String(browser.url), JSON.stringify(f.launched), await readFile(fresh.getSessionFile(), "utf8")]) {
    assert.doesNotMatch(value, /violet compass/);
  }
  for (const file of await readdir(join(f.root, "attempts"))) {
    assert.deepEqual(JSON.parse(await readFile(join(f.root, "attempts", file), "utf8")), { sourceId: f.id, destinationId: fresh.getSessionId() });
  }
});
