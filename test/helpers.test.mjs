import test from "node:test";
import { execFile } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHelpers } from "../src/helpers.ts";
import { createHelperFileTools } from "../src/helper-files.ts";
import { aggregateHelperUsage } from "../src/helpers.ts";
import { createHelperWorker } from "../src/helper-worker.ts";
import { startChatServer } from "../src/server.ts";

const lunaKey = JSON.stringify(["openai", "gpt-6-luna"]);
const models = [{ key: lunaKey, label: "Luna", efforts: ["low", "medium", "high"] }];
const createFileTools = async () => ({ read: async (path) => ({ path, text: "uncommitted source" }), list: async () => ["src/live.ts"], search: async () => [] });
const fakeWorker = (run = async () => "finding") => ({ model: { provider: "openai", id: "gpt-6-luna" }, thinkingLevel: "high", run, dispose() {} });
const resolveModel = async (key, effort) => {
  if (key !== models[0].key || !models[0].efforts.includes(effort)) throw new Error("unavailable");
  return { model: { provider: "openai", id: "gpt-6-luna" }, effort };
};
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

test("helpers are opt-in, support one and paired jobs, and enforce total budget across overlaps", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-helpers-"));
  try {
    await writeFile(join(root, "source.ts"), "live uncommitted source");
    const waits = [];
    const controller = createHelpers({ cwd: root, models: () => models, resolveModel, createFileTools, openWorker: async () => fakeWorker(async (brief) => { const wait = deferred(); waits.push({ brief, wait }); return wait.promise; }) });
    assert.equal(controller.snapshot().enabled, false);
    const denied = controller.arm("off", 1);
    assert.equal(denied, undefined);
    controller.setEnabled(true);
    const request = controller.arm("req", 1);
    assert.ok(request);
    const first = controller.dispatch([{ id: "scout", brief: "inspect" }], { requestId: "req", branch: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    const pair = controller.dispatch([{ id: "verifier", brief: "independent" }], { requestId: "req", branch: 1 });
    await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(controller.dispatch([{ id: "scout", brief: "third" }], { requestId: "req", branch: 1 }), /already working|two helper starts/);
    waits[0].wait.resolve("scout result");
    waits[1].wait.resolve("verifier result");
    assert.equal((await first)[0].report, "scout result");
    assert.equal((await pair)[0].report, "verifier result");
    assert.equal(controller.snapshot().cards.scout.finding, "scout result");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("overlapping calls cannot exceed two reserved starts, including startup failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-helpers-"));
  try {
    const entered = deferred();
    const controller = createHelpers({ cwd: root, models: () => models, resolveModel, createFileTools, openWorker: async () => { entered.resolve(); throw new Error("offline worker failure"); } });
    controller.setEnabled(true);
    controller.arm("r", 2);
    const a = controller.dispatch([{ id: "scout", brief: "one" }], { requestId: "r", branch: 2 });
    const b = controller.dispatch([{ id: "verifier", brief: "two" }], { requestId: "r", branch: 2 });
    await entered.promise;
    assert.deepEqual((await Promise.all([a, b])).map((items) => items[0].status), ["error", "error"]);
    await assert.rejects(controller.dispatch([{ id: "scout", brief: "third" }], { requestId: "r", branch: 2 }), /two helper starts/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Stop is request-scoped, settles a non-cooperative run, and preserves a completed sibling", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-helpers-"));
  try {
    let resolveSlow;
    let disposed = 0;
    const controller = createHelpers({ cwd: root, models: () => models, resolveModel, createFileTools, openWorker: async () => ({ ...fakeWorker((brief) => brief === "slow" ? new Promise((resolve) => { resolveSlow = resolve; }) : Promise.resolve("done")), dispose() { disposed++; } }) });
    controller.setEnabled(true);
    controller.arm("r", 3);
    const run = controller.dispatch([{ id: "scout", brief: "fast" }, { id: "verifier", brief: "slow" }], { requestId: "r", branch: 3 });
    await new Promise((resolve) => setImmediate(resolve));
    const requestId = controller.snapshot().requestId;
    assert.equal(controller.stop("stale-request"), false);
    assert.equal(controller.snapshot().canStop, true);
    assert.equal(controller.stop(requestId), true);
    resolveSlow("late report");
    const result = await run;
    assert.equal(result[0].status, "done");
    assert.equal(result[1].status, "stopped");
    assert.equal(controller.snapshot().cards.scout.finding, "done");
    assert.equal(controller.snapshot().cards.verifier.finding, undefined);
    assert.equal(controller.stop(requestId), false);
    assert.ok(disposed >= 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Stop during model resolution settles promptly and ignores its late completion", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-helpers-"));
  try {
    const pending = deferred(); let workerStarts = 0;
    const controller = createHelpers({ cwd: root, models: () => models, resolveModel: () => pending.promise, createFileTools, openWorker: async () => { workerStarts++; return fakeWorker(); } });
    controller.setEnabled(true); controller.arm("resolution", 9);
    const run = controller.dispatch([{ id: "scout", brief: "bounded" }], { requestId: "resolution", branch: 9 });
    assert.equal(controller.stop("resolution"), true);
    const result = await run;
    assert.equal(result[0].status, "stopped");
    pending.resolve({ model: { provider: "openai", id: "gpt-6-luna" }, effort: "high" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(workerStarts, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("every created worker is disposed once on profile mismatch and rejected run, with no false Finished result", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-helper-cleanup-"));
  try {
    const disposed = { scout: 0, verifier: 0 };
    let scenario = "model";
    const controller = createHelpers({ cwd: root, models: () => models, resolveModel, createFileTools,
      openWorker: async ({ model, thinkingLevel }) => ({
        model: scenario === "model" ? { provider: "openai", id: "wrong-model" } : model.model,
        thinkingLevel: scenario === "effort" ? (thinkingLevel === "low" ? "high" : "low") : thinkingLevel,
        run: async () => { if (scenario === "reject") throw new Error("private provider diagnostic with token=secret"); return scenario === "empty" ? "  " : "finding"; },
        dispose() { disposed[scenario === "effort" ? "verifier" : "scout"]++; },
      }) });
    controller.setEnabled(true);
    for (const [index, id, mode, effort] of [[1, "scout", "model", "high"], [2, "verifier", "effort", "low"], [3, "scout", "reject", "high"], [4, "scout", "empty", "high"]]) {
      scenario = mode;
      controller.updateProfile(id, { model: lunaKey, effort });
      const requestId = `cleanup-${index}`;
      controller.arm(requestId, index);
      const result = await controller.dispatch([{ id, brief: mode }], { requestId, branch: index });
      assert.equal(result[0].status, "error");
      assert.notEqual(controller.snapshot().cards[id].status, "done");
      if (mode === "model") assert.match(controller.snapshot().cards[id].error, /selected model/);
      if (mode === "effort") assert.match(controller.snapshot().cards[id].error, /selected effort/);
      if (mode === "reject") assert.doesNotMatch(controller.snapshot().cards[id].error, /private provider diagnostic|secret/);
      if (mode === "empty") assert.match(controller.snapshot().cards[id].error, /finalized finding/);
    }
    assert.deepEqual(disposed, { scout: 3, verifier: 1 });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Stop during non-cooperative worker startup settles and disposes a late session once", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-helpers-"));
  try {
    const pending = deferred(); let disposed = 0; let runStarted = false;
    const controller = createHelpers({ cwd: root, models: () => models, resolveModel, createFileTools, openWorker: () => pending.promise });
    controller.setEnabled(true); controller.arm("startup", 10);
    const run = controller.dispatch([{ id: "scout", brief: "bounded" }], { requestId: "startup", branch: 10 });
    await new Promise((resolve) => setImmediate(resolve));
    controller.stop("startup");
    assert.equal((await run)[0].status, "stopped");
    pending.resolve({ ...fakeWorker(() => { runStarted = true; }), dispose() { disposed++; } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(disposed, 1);
    assert.equal(runStarted, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("independent helper timeout preserves sibling success", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-helpers-"));
  try {
    const controller = createHelpers({ cwd: root, models: () => models, resolveModel, createFileTools, timeoutMs: 25,
      openWorker: async () => fakeWorker((brief) => brief === "fast" ? Promise.resolve("sibling success") : new Promise(() => {})) });
    controller.setEnabled(true); controller.arm("timeout", 11);
    const result = await controller.dispatch([{ id: "scout", brief: "fast" }, { id: "verifier", brief: "slow" }], { requestId: "timeout", branch: 11 });
    assert.deepEqual(result.map(({ status }) => status), ["done", "error"]);
    assert.equal(controller.snapshot().cards.scout.finding, "sibling success");
    assert.match(controller.snapshot().cards.verifier.error, /timed out/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("helper path validation rejects absolute, traversal, Git, credential and link targets before reader access", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-helper-files-"));
  const outside = await mkdtemp(join(tmpdir(), "pi-chat-private-"));
  try {
    await mkdir(join(root, ".git"));
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/live.ts"), "uncommitted content");
    await writeFile(join(root, ".env"), "secret");
    await writeFile(join(outside, "secret.txt"), "outside");
    await symlink(join(outside, "secret.txt"), join(root, "src", "escape.txt"));
    const reader = async (cwd, _identity, action, path) => {
      if (action === "list") return Buffer.from("src/live.ts\0", "utf8");
      if (path.includes("escape") || path.includes(".env") || path.includes(".git")) throw new Error("rooted reader rejected path");
      return readFile(new URL(path, `file://${root}/`));
    };
    const tools = await createHelperFileTools(root, { reader });
    assert.match((await tools.read("src/live.ts")).text, /uncommitted content/);
    await assert.rejects(tools.read("../secret.txt"));
    await assert.rejects(tools.read(join(root, "src/live.ts")));
    await assert.rejects(tools.read(".env"));
    await assert.rejects(tools.read(".git/config"));
    await assert.rejects(tools.read("src/escape.txt"));
    assert.deepEqual((await tools.search("uncommitted", "src")).map((item) => item.path), ["src/live.ts"]);
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test("the built rooted reader enforces root/private/link policy directly or is explicitly unavailable", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-native-reader-"));
  const outside = await mkdtemp(join(tmpdir(), "pi-chat-native-outside-"));
  try {
    await mkdir(join(root, "src"));
    await mkdir(join(root, ".git"));
    await writeFile(join(root, "src/live.ts"), "uncommitted-native-reader-evidence");
    await writeFile(join(root, ".env"), "private secret");
    await writeFile(join(outside, "outside.ts"), "outside");
    await symlink(join(outside, "outside.ts"), join(root, "src/escape.ts"));
    const canonical = await import("node:fs/promises").then(({ realpath }) => realpath(root));
    const identity = await import("node:fs/promises").then(({ stat }) => stat(canonical, { bigint: true }));
    const binary = fileURLToPath(new URL(`../src/native/helper-files-reader-${process.platform}`, import.meta.url));
    const run = (action, path) => new Promise((resolve, reject) => execFile(binary, [canonical, String(identity.dev), String(identity.ino), action, path],
      { cwd: "/", env: {}, encoding: "buffer", maxBuffer: 200_000, timeout: 5000 }, (error, stdout) => error ? reject(error) : resolve(Buffer.from(stdout))));
    try {
      assert.match((await run("read", "src/live.ts")).toString("utf8"), /uncommitted-native-reader-evidence/);
      await assert.rejects(run("read", "src/escape.ts"));
      await assert.rejects(run("read", ".env"));
      await assert.rejects(run("read", ".git/config"));
      await assert.rejects(run("read", "../outside.ts"));
      await assert.rejects(run("read", join(outside, "outside.ts")));
      const listed = (await run("list", ".")).toString("utf8").split("\0");
      assert.ok(listed.includes("src/live.ts"));
      assert.ok(!listed.includes(".env"));
      assert.ok(!listed.some((path) => path.startsWith(".git/")));
      assert.ok(!listed.includes("src/escape.ts"));
    } catch (error) {
      if (error?.code === "ENOENT") return; // Explicit setup prerequisite; never fall back to Node path reads.
      throw error;
    }
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test("the platform reader either proves rooted live access or fails closed with setup guidance", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-rooted-reader-"));
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/live.ts"), "uncommitted-reader-evidence");
    const tools = await createHelperFileTools(root);
    try {
      assert.match((await tools.read("src/live.ts")).text, /uncommitted-reader-evidence/);
      assert.ok((await tools.list("src")).includes("src/live.ts"));
    } catch (error) {
      assert.match(error.message, /secure helper reader is not installed|kernel-enforced rooted file access|supported only on macOS and Linux/);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("authenticated helpers API settings do not launch jobs; Stop preserves an already completed sibling", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-helpers-"));
  try {
    const slow = deferred(), pending = deferred();
    let starts = 0;
    const candidate = process.env.PI_CHAT_VERIFICATION_CANDIDATE;
    const makeHelpers = candidate ? (await import(pathToFileURL(join(candidate, "src/helpers.ts")))).createHelpers : createHelpers;
    const startServer = candidate ? (await import(pathToFileURL(join(candidate, "src/server.ts")))).startChatServer : startChatServer;
    const controller = makeHelpers({ cwd: root, models: () => models, resolveModel, createFileTools, openWorker: async () => {
      starts++;
      return fakeWorker(async (brief) => {
        if (brief === "slow") { pending.resolve(); return slow.promise; }
        return "completed finding";
      });
    } });
    const server = await startServer({ chat: { helpers: controller, getBranch: () => [], isIdle: () => true } });
    t.after(server.close);
    const url = new URL(server.url);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
    assert.equal((await fetch(`${url.origin}/chat/helpers.js`)).status, 200, "monitor module is served by the loopback page");
    assert.equal((await fetch(`${url.origin}/chat/helpers.css`)).status, 200, "monitor styles are served by the loopback page");
    assert.equal((await fetch(`${url.origin}/api/helpers`)).status, 401);
    let response = await fetch(`${url.origin}/api/helpers`, { headers });
    let state = await response.json();
    assert.equal(state.enabled, false);
    assert.equal(state.cards.scout.status, "ready");
    response = await fetch(`${url.origin}/api/helpers`, { method: "POST", headers, body: JSON.stringify({ action: "toggle", enabled: true }) });
    state = await response.json();
    assert.equal(state.enabled, true);
    assert.equal(state.cards.verifier.status, "ready");
    response = await fetch(`${url.origin}/api/helpers`, { method: "POST", headers, body: JSON.stringify({ action: "profile", id: "scout", model: models[0].key, effort: "high" }) });
    assert.equal(response.status, 200);
    assert.equal(controller.snapshot().profiles.scout.effort, "high");
    assert.equal(starts, 0);
    controller.arm("api-request", 42);
    const input = { requestId: "api-request", branch: 42 };
    await controller.dispatch([{ id: "scout", brief: "fast" }], input);
    const run = controller.dispatch([{ id: "verifier", brief: "slow" }], input);
    await pending.promise;
    response = await fetch(`${url.origin}/api/helpers`, { method: "POST", headers, body: JSON.stringify({ action: "stop", requestId: "stale-request" }) });
    assert.equal((await response.json()).stopAccepted, false);
    assert.equal(controller.snapshot().requestId, "api-request");
    response = await fetch(`${url.origin}/api/helpers`, { method: "POST", headers, body: JSON.stringify({ action: "stop", requestId: "api-request" }) });
    state = await response.json();
    assert.equal(state.stopAccepted, true);
    assert.equal(state.cards.scout.status, "done");
    assert.equal(state.cards.scout.finding, "completed finding");
    assert.equal(state.cards.verifier.status, "stopped");
    assert.equal((await run)[0].status, "stopped");
    slow.resolve("late result must be ignored");
    await new Promise((resolve) => setImmediate(resolve));
    state = await (await fetch(`${url.origin}/api/helpers`, { headers })).json();
    assert.equal(state.cards.scout.finding, "completed finding");
    assert.equal(state.cards.verifier.status, "stopped");
    assert.equal(state.cards.verifier.finding, undefined);
    assert.equal((await fetch(`${url.origin}/api/helpers`, { method: "POST", headers: { ...headers, Origin: "https://evil.example" }, body: JSON.stringify({ action: "toggle", enabled: false }) })).status, 403);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("worker reports only SDK-recorded usage and uses an explicit empty resource loader", async () => {
  const usage = { input: 3, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens: 6, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } };
  let options; let disposed = 0; let prompted;
  const manager = { entries: [], getBranch() { return this.entries; } };
  const worker = await createHelperWorker({ cwd: "/fixture", agentDir: "/unused", model: { provider: "openai", id: "gpt-6-luna" }, thinkingLevel: "high", tools: {}, sdk: {
    SettingsManager: { inMemory: () => ({}) }, createExtensionRuntime: () => ({ runtime: true }), SessionManager: { inMemory: () => manager },
    createAgentSession: async (value) => {
      options = value;
      return { session: { model: value.model, thinkingLevel: value.thinkingLevel, prompt: async (value) => { prompted = value; manager.entries.push({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "bounded result" }], usage } }); },
        getLastAssistantText: () => "must not be trusted over finalized branch", dispose: () => { disposed++; }, abort: async () => {} } };
    },
  } });
  const outcome = await worker.run("one exact brief");
  assert.equal(outcome.report, "bounded result");
  assert.match(prompted, /one exact brief/);
  assert.deepEqual(outcome.usage, usage);
  assert.deepEqual(options.tools, ["helper_read", "helper_list", "helper_search"]);
  assert.deepEqual(options.resourceLoader.getExtensions().extensions, []);
  assert.deepEqual(options.resourceLoader.getSkills().skills, []);
  assert.deepEqual(options.resourceLoader.getPrompts().prompts, []);
  assert.match(options.resourceLoader.getSystemPrompt(), /read-only helper/);
  assert.equal(options.resourceLoader.getContextFiles, undefined);
  worker.dispose(); worker.dispose();
  assert.equal(disposed, 1);
  const combined = aggregateHelperUsage([usage, usage]);
  assert.equal(combined.input, 6);
  assert.equal(combined.cost.total, 0.06);
});

test("worker rejects provider failures and all non-final, truncated, or empty assistant outputs", async () => {
  const makeWorker = async (prompt) => {
    const manager = { entries: [], getBranch() { return this.entries; } };
    return createHelperWorker({ cwd: "/fixture", agentDir: "/unused", model: { provider: "openai", id: "gpt-6-luna" }, thinkingLevel: "high", tools: {}, sdk: {
      SettingsManager: { inMemory: () => ({}) }, createExtensionRuntime: () => ({}), SessionManager: { inMemory: () => manager },
      createAgentSession: async (options) => ({ session: { model: options.model, thinkingLevel: options.thinkingLevel,
        prompt: async () => { const message = await prompt(); if (message) manager.entries.push({ type: "message", message: { role: "assistant", ...message } }); },
        dispose() {}, abort: async () => {} } }),
    } });
  };
  const secret = new Error("private provider diagnostic token=secret");
  const throwing = await makeWorker(async () => { throw secret; });
  await assert.rejects(throwing.run("request"), (error) => /provider request failed/.test(error.message) && !/secret/.test(error.message));
  const failed = await makeWorker(async () => ({ stopReason: "error", content: [{ type: "text", text: "secret" }] }));
  await assert.rejects(failed.run("request"), /provider request failed/);
  const truncated = await makeWorker(async () => ({ stopReason: "length", content: [{ type: "text", text: "partial" }] }));
  await assert.rejects(truncated.run("request"), /output limit/);
  const nonFinal = await makeWorker(async () => ({ stopReason: "toolUse", content: [{ type: "text", text: "partial" }] }));
  await assert.rejects(nonFinal.run("request"), /finalized answer/);
  const empty = await makeWorker(async () => ({ stopReason: "stop", content: [{ type: "text", text: "  " }] }));
  await assert.rejects(empty.run("request"), /no finding/);
});

test("defaults remain Luna/High and unavailable profile pairs fail without substitution", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-helpers-"));
  try {
    const controller = createHelpers({ cwd: root, models: () => models, resolveModel: async () => undefined, createFileTools, openWorker: async () => { throw new Error("must not start"); } });
    assert.equal(controller.snapshot().profiles.scout.model, lunaKey);
    assert.equal(controller.snapshot().profiles.verifier.effort, "high");
    controller.updateProfile("scout", { model: models[0].key, effort: "high" });
    assert.throws(() => controller.updateProfile("verifier", { model: "missing/model", effort: "high" }), /unavailable/);
    controller.setEnabled(true);
    controller.arm("r", 4);
    const result = await controller.dispatch([{ id: "scout", brief: "read" }], { requestId: "r", branch: 4 });
    assert.equal(result[0].status, "error");
    assert.match(controller.snapshot().cards.scout.error, /unavailable/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
