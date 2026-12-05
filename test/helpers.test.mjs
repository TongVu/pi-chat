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
const createFileTools = async () => ({ read: async (path) => ({ path, text: "uncommitted source" }),
  list: async () => ({ paths: ["src/live.ts"], complete: true }), search: async () => ({ matches: [], complete: true, scanned: 1 }) });
const fakeWorker = (run = async () => "finding") => ({ model: { provider: "openai", id: "gpt-6-luna" }, thinkingLevel: "high", run, dispose() {} });
const resolveModel = async (key, effort) => {
  if (key !== models[0].key || !models[0].efforts.includes(effort)) throw new Error("unavailable");
  return { model: { provider: "openai", id: "gpt-6-luna" }, effort };
};
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

function progressWorkerFixture({ onPrompt } = {}) {
  const subscriptions = [];
  let disposed = 0, aborted = 0;
  const manager = { entries: [], getBranch() { return this.entries; } };
  const sdk = {
    SettingsManager: { inMemory: () => ({}) }, createExtensionRuntime: () => ({}),
    SessionManager: { inMemory: () => manager },
    createAgentSession: async (options) => {
      const listeners = new Set();
      subscriptions.push(listeners);
      return { session: {
        model: options.model, thinkingLevel: options.thinkingLevel,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async prompt(input) { await onPrompt?.(options, listeners, manager, input); },
        abort() { aborted++; }, dispose() { disposed++; },
      } };
    },
  };
  const openWorker = (config) => createHelperWorker({ cwd: config.cwd, agentDir: "/unused", model: config.model.model,
    thinkingLevel: config.thinkingLevel, tools: config.tools, sdk });
  return { openWorker, get listeners() { return new Set(subscriptions.flatMap((set) => [...set])); }, manager, get disposed() { return disposed; }, get aborted() { return aborted; } };
}

test("helpers default on, respect opt-out, and enforce the total budget across overlaps", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-helpers-"));
  try {
    await writeFile(join(root, "source.ts"), "live uncommitted source");
    const waits = [];
    const controller = createHelpers({ cwd: root, models: () => models, resolveModel, createFileTools, openWorker: async () => fakeWorker(async (brief) => { const wait = deferred(); waits.push({ brief, wait }); return wait.promise; }) });
    assert.equal(controller.snapshot().enabled, true);
    assert.equal(controller.snapshot().canStop, false);
    controller.setEnabled(false);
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

test("SDK model progress after the last file result lets a helper finish beyond the idle deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ready = deferred(), final = deferred();
  const fixture = progressWorkerFixture({ onPrompt: async (options, listeners, manager) => {
    await options.customTools.find(({ name }) => name === "helper_search").execute("tool", { query: "needle", path: "src" });
    ready.resolve();
    await final.promise;
    manager.entries.push({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "finalized finding" }] } });
  } });
  const controller = createHelpers({ cwd: "/fixture", resolveModel, createFileTools, idleTimeoutMs: 90, jobTimeoutMs: 400, openWorker: fixture.openWorker });
  controller.arm("model-active", 31);
  const run = controller.dispatch([{ id: "scout", brief: "inspect" }], { requestId: "model-active", branch: 31 });
  await ready.promise;
  assert.equal(controller.snapshot().cards.scout.activity[0].coverage, "complete");
  const emit = (type, delta) => { for (const listener of fixture.listeners) listener({ type: "message_update", message: { role: "assistant" }, assistantMessageEvent: { type, delta } }); };
  t.mock.timers.tick(80);
  emit("text_delta", "A meaningful partial answer");
  t.mock.timers.tick(80);
  emit("thinking_delta", "considering evidence");
  t.mock.timers.tick(80);
  emit("toolcall_delta", JSON.stringify({ path: "src/live.ts" }));
  t.mock.timers.tick(10);
  assert.equal(controller.snapshot().cards.scout.status, "working", "each meaningful delta extends idle beyond the previous deadline");
  assert.equal(controller.snapshot().cards.scout.finding, undefined, "streamed content is never published as a partial finding");
  assert.equal(controller.snapshot().cards.scout.activity.length, 1, "model output is not file activity");
  t.mock.timers.tick(30);
  final.resolve();
  const result = await run;
  assert.equal(result[0].report, "finalized finding");
  assert.equal(controller.snapshot().cards.scout.finding, "finalized finding");
  assert.equal(fixture.listeners.size, 0);
});

test("SDK noise cannot prevent idle expiry after genuine helper progress stops", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ready = deferred(), final = deferred();
  const fixture = progressWorkerFixture({ onPrompt: async (options, listeners) => {
    await options.customTools.find(({ name }) => name === "helper_search").execute("tool", { query: "needle", path: "src" });
    ready.resolve();
    await final.promise;
  } });
  const controller = createHelpers({ cwd: "/fixture", resolveModel, createFileTools, idleTimeoutMs: 90, jobTimeoutMs: 180, openWorker: fixture.openWorker });
  controller.arm("model-idle", 32);
  const run = controller.dispatch([{ id: "verifier", brief: "inspect" }], { requestId: "model-idle", branch: 32 });
  await ready.promise;
  t.mock.timers.tick(60);
  for (const listener of fixture.listeners) listener({ type: "message_update", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "real progress" } });
  t.mock.timers.tick(29);
  for (const listener of fixture.listeners) {
    listener({ type: "message_update", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "   " } });
    listener({ type: "turn_start" });
    listener({ type: "tool_execution_start" });
  }
  t.mock.timers.tick(1);
  assert.equal(controller.snapshot().cards.verifier.status, "working", "genuine model progress renewed idle");
  t.mock.timers.tick(59);
  assert.equal(controller.snapshot().cards.verifier.status, "working", "noise did not move the renewed deadline");
  t.mock.timers.tick(1);
  const result = await run;
  assert.equal(result[0].status, "error");
  assert.match(result[0].error, /timed out waiting for model or file progress/);
  assert.equal(controller.snapshot().cards.verifier.finding, undefined);
  assert.equal(fixture.listeners.size, 0, "idle expiry disposes and unsubscribes exactly once");
  final.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.snapshot().cards.verifier.finding, undefined, "late settlement cannot publish a finding");
  assert.equal(fixture.disposed, 1);
  assert.equal(fixture.aborted, 1);
});

test("SDK model progress cannot extend the hard deadline or affect a replacement helper job", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ready = { old: deferred(), replacement: deferred() }, pending = { old: deferred(), replacement: deferred() };
  const fixture = progressWorkerFixture({ onPrompt: async (options, listeners, manager, input) => {
    const job = input.includes("replacement") ? "replacement" : "old";
    ready[job].resolve([...listeners]);
    await pending[job].promise;
    manager.entries.push({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `${job} finding` }] } });
  } });
  const controller = createHelpers({ cwd: "/fixture", resolveModel, createFileTools, idleTimeoutMs: 90, jobTimeoutMs: 180, openWorker: fixture.openWorker });
  controller.arm("model-hard-old", 33);
  const oldRun = controller.dispatch([{ id: "scout", brief: "old" }], { requestId: "model-hard-old", branch: 33 });
  const oldListeners = await ready.old.promise;
  for (const time of [60, 60, 50]) {
    t.mock.timers.tick(time);
    for (const listener of oldListeners) listener({ type: "message_update", message: { role: "assistant" }, assistantMessageEvent: { type: "thinking_delta", delta: "ongoing reasoning" } });
  }
  t.mock.timers.tick(10);
  assert.equal(controller.snapshot().cards.scout.status, "error");
  assert.match(controller.snapshot().cards.scout.error, /total time limit/);
  assert.equal(fixture.listeners.size, 0);
  assert.equal(fixture.disposed, 1, "hard expiry disposes the old worker");
  assert.equal(fixture.aborted, 1, "hard expiry aborts the old session");
  controller.arm("model-hard-new", 34);
  const replacementRun = controller.dispatch([{ id: "scout", brief: "replacement" }], { requestId: "model-hard-new", branch: 34 });
  const newListeners = await ready.replacement.promise;
  assert.equal(newListeners.length, 1);
  assert.equal(fixture.listeners.size, 1);
  t.mock.timers.tick(60);
  for (const listener of oldListeners) listener({ type: "message_update", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "late old progress" } });
  pending.old.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(30);
  assert.equal(controller.snapshot().cards.scout.status, "error", "stale old progress cannot extend the replacement idle deadline");
  assert.match(controller.snapshot().cards.scout.error, /timed out waiting for model or file progress/);
  assert.equal(controller.snapshot().cards.scout.finding, undefined);
  assert.equal(fixture.listeners.size, 0);
  pending.replacement.resolve();
  assert.equal((await replacementRun)[0].status, "error");
  assert.equal((await oldRun)[0].status, "error");
  assert.equal(controller.snapshot().cards.scout.finding, undefined, "late reports from either worker cannot alter the replacement card");
  assert.equal(fixture.disposed, 2);
  assert.equal(fixture.aborted, 2);
});

test("idle timeout still stops a stalled helper and preserves sibling success", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stalled = deferred(), ready = deferred();
  const controller = createHelpers({ cwd: "/fixture", resolveModel, idleTimeoutMs: 90, jobTimeoutMs: 180,
    createFileTools: async () => ({ search: async () => ({ complete: false, matches: [], reason: "deadline" }) }),
    openWorker: async ({ tools }) => fakeWorker(async (brief) => {
      if (brief === "fast") return "sibling success";
      ready.resolve(tools);
      return stalled.promise;
    }) });
  controller.arm("timeout", 11);
  const run = controller.dispatch([{ id: "scout", brief: "fast" }, { id: "verifier", brief: "slow" }], { requestId: "timeout", branch: 11 });
  const tools = await ready.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.snapshot().cards.scout.finding, "sibling success");
  t.mock.timers.tick(80);
  await tools.search("literal", "src");
  t.mock.timers.tick(10);
  const result = await run;
  assert.deepEqual(result.map(({ status }) => status), ["done", "error"]);
  assert.equal(controller.snapshot().cards.scout.finding, "sibling success");
  assert.match(controller.snapshot().cards.verifier.error, /timed out waiting for model or file progress/);
  stalled.resolve("late report");
});

test("file progress lets a helper finish beyond the idle deadline without extending its hard cap", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ready = { scout: deferred(), verifier: deferred() }, report = { scout: deferred(), verifier: deferred() };
  const controller = createHelpers({ cwd: "/fixture", resolveModel, createFileTools, idleTimeoutMs: 90, jobTimeoutMs: 180,
    openWorker: async ({ tools }) => fakeWorker((id) => { ready[id].resolve(tools); return report[id].promise; }) });
  controller.arm("progress", 12);
  const run = controller.dispatch([{ id: "scout", brief: "scout" }, { id: "verifier", brief: "verifier" }], { requestId: "progress", branch: 12 });
  const scout = await ready.scout.promise, verifier = await ready.verifier.promise;
  t.mock.timers.tick(60);
  await scout.list("src");
  await verifier.read("src/live.ts");
  t.mock.timers.tick(60);
  assert.equal(controller.snapshot().cards.scout.status, "working", "successful discovery refreshed the idle deadline");
  assert.equal(controller.snapshot().cards.verifier.status, "working", "successful read refreshed the idle deadline");
  report.scout.resolve("finding after 120 ms");
  await verifier.read("src/live.ts");
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(60);
  const result = await run;
  assert.equal(result[0].report, "finding after 120 ms");
  assert.match(result[1].error, /timed out at its total time limit/);
  assert.equal(controller.snapshot().canStop, false);
  report.verifier.resolve("late report");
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
      if (action === "list") return Buffer.concat([Buffer.from([0x50, 0x49, 0x46, 0x4c, 1, 67]), Buffer.from("src/live.ts\0", "utf8")]);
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
    assert.deepEqual((await tools.search("uncommitted", "src")).matches.map((item) => item.path), ["src/live.ts"]);
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test("the built rooted reader enforces root/private/link policy directly or is explicitly unavailable", async (t) => {
  if (!["darwin", "linux"].includes(process.platform)) return t.skip(`${process.platform}: no supported native reader`);
  const root = await mkdtemp(join(tmpdir(), "pi-chat-native-reader-"));
  const outside = await mkdtemp(join(tmpdir(), "pi-chat-native-outside-"));
  try {
    await mkdir(join(root, "src"));
    await mkdir(join(root, ".git"));
    await mkdir(join(root, "many"));
    await mkdir(join(root, "visits"));
    await writeFile(join(root, "src/live.ts"), "uncommitted-native-reader-evidence");
    const collisionBytes = Buffer.concat([Buffer.from([0x50, 0x49, 0x46, 0x52, 1]), Buffer.from("looks-like-frame")]);
    await writeFile(join(root, "src/collision.ts"), collisionBytes);
    for (let index = 0; index < 45; index++) await writeFile(join(root, "many", `file-${index}.ts`), "x");
    for (let index = 0; index < 3001; index++) await writeFile(join(root, "visits", `.env-${index}`), "private");
    let deepPath = join(root, "deep"); await mkdir(deepPath);
    for (let index = 0; index < 48; index++) { deepPath = join(deepPath, `d${index}`); await mkdir(deepPath); }
    await writeFile(join(deepPath, "too-deep.ts"), "not enumerated");
    await writeFile(join(root, ".env"), "private secret");
    await writeFile(join(outside, "outside.ts"), "outside");
    await symlink(join(outside, "outside.ts"), join(root, "src/escape.ts"));
    const canonical = await import("node:fs/promises").then(({ realpath }) => realpath(root));
    const identity = await import("node:fs/promises").then(({ stat }) => stat(canonical, { bigint: true }));
    const binary = fileURLToPath(new URL(`../src/native/helper-files-reader-${process.platform}`, import.meta.url));
    const run = (action, path) => new Promise((resolve, reject) => execFile(binary, [canonical, String(identity.dev), String(identity.ino), "pi-chat-helper-v1", action, path],
      { cwd: "/", env: {}, encoding: "buffer", maxBuffer: 200_000, timeout: 5000 }, (error, stdout) => error ? reject(error) : resolve(Buffer.from(stdout))));
    let nativeRead;
    try { nativeRead = await run("read", "src/live.ts"); }
    catch (error) {
      if (error?.code === "ENOENT") return t.skip(`${process.platform}: reader not built; run npm run build:helper-reader`);
      if (error?.code === 4) return t.skip(`${process.platform}: required kernel containment unavailable`);
      throw error;
    }
    assert.deepEqual([...nativeRead.subarray(0, 5)], [0x50, 0x49, 0x46, 0x52, 1]);
    assert.match(nativeRead.subarray(5).toString("utf8"), /uncommitted-native-reader-evidence/);
    const collision = await run("read", "src/collision.ts");
    assert.deepEqual(collision.subarray(5), collisionBytes, "file data beginning with the frame marker stays payload after versioned invocation");
    await assert.rejects(new Promise((resolve, reject) => execFile(binary, [canonical, String(identity.dev), String(identity.ino), "read", "src/collision.ts"],
      { cwd: "/", env: {}, encoding: "buffer", maxBuffer: 200_000, timeout: 5000 }, (error, stdout) => error ? reject(error) : resolve(stdout))),
      error => error.code === 2 || error.status === 2, "legacy unversioned invocation is rejected with incompatible-protocol status");
    await assert.rejects(run("read", "src/escape.ts"), error => error.code === 7 || error.status === 7);
    await assert.rejects(run("read", ".env"), error => error.code === 7 || error.status === 7);
    await assert.rejects(run("read", ".git/config"));
    await assert.rejects(run("read", "../outside.ts"));
    await assert.rejects(run("read", join(outside, "outside.ts")));
    const listing = await run("list", ".");
    assert.deepEqual([...listing.subarray(0, 5)], [0x50, 0x49, 0x46, 0x4c, 1]);
    assert.ok(listing[5] === 67 || listing[5] === 76);
    const listed = listing.subarray(6).toString("utf8").split("\0");
    assert.ok(!listed.includes(".env"));
    assert.ok(!listed.some((path) => path.startsWith(".git/")));
    assert.ok(!listed.includes("src/escape.ts"));
    const sourceListing = await run("list", "src");
    assert.equal(sourceListing[5], 67, "small eligible scope is explicitly complete");
    assert.ok(sourceListing.subarray(6).toString("utf8").split("\0").includes("src/live.ts"));
    const platformTools = await createHelperFileTools(root, { discoveryTimeoutMs: 4000.75 });
    assert.equal((await platformTools.read("src/collision.ts")).text, collisionBytes.toString("utf8"), "the versioned backend framing does not mistake a legacy payload prefix for protocol");
    const publicList = await platformTools.list("src");
    assert.equal(publicList.complete, true); assert.ok(publicList.paths.includes("src/live.ts"));
    const publicSearch = await platformTools.search("uncommitted-native-reader-evidence", "src");
    assert.equal(publicSearch.complete, true);
    assert.deepEqual(publicSearch.matches.map(({ path }) => path), ["src/live.ts"]);
    await assert.rejects(platformTools.read("src/escape.ts"), /denied/);
    for (let i = 0; i < 70; i++) await assert.rejects(platformTools.read("src/escape.ts"), /previously denied/);
    assert.match((await platformTools.read("src/live.ts")).text, /uncommitted-native-reader-evidence/, "cached denial does not block a valid rooted read");
    const many = await run("list", "many");
    assert.equal(many[5], 76, "eligible paths beyond result limit are explicitly partial");
    assert.equal(many.subarray(6).toString("utf8").split("\0").filter(Boolean).length, 40);
    const visited = await run("list", "visits");
    assert.equal(visited[5], 76, "visit-limited traversal is explicitly partial even with no returned paths");
    assert.equal(visited.subarray(6).length, 0);
    const deep = await run("list", "deep");
    assert.equal(deep[5], 76, "paths below the depth limit are explicitly partial");
    t.diagnostic(`${process.platform}: native read, path rejection, framing, and enumeration limits exercised`);
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test("the platform reader either proves rooted live access or fails closed with setup guidance", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-rooted-reader-"));
  try {
    if (!["darwin", "linux"].includes(process.platform)) {
      await assert.rejects(createHelperFileTools(root), /supported only on macOS and Linux/);
      t.diagnostic(`${process.platform}: unsupported-platform branch; no native containment exercised`);
      return;
    }
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/live.ts"), "uncommitted-reader-evidence");
    const tools = await createHelperFileTools(root);
    let source;
    try { source = await tools.read("src/live.ts"); }
    catch (error) {
      assert.equal(error.code, "HELPER_SETUP");
      assert.match(error.message, /reader is missing.*npm run build:helper-reader|kernel-enforced rooted file access/);
      t.diagnostic(`${process.platform}: setup-only branch; no native containment exercised`);
      return;
    }
    assert.equal(source.text, "uncommitted-reader-evidence");
    assert.ok((await tools.list("src")).paths.includes("src/live.ts"));
    t.diagnostic(`${process.platform}: native read and list exercised`);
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
    assert.equal(state.enabled, true);
    assert.equal(state.cards.scout.status, "ready");
    response = await fetch(`${url.origin}/api/helpers`, { method: "POST", headers, body: JSON.stringify({ action: "toggle", enabled: false }) });
    assert.equal((await response.json()).enabled, false);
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

test("helper worker callbacks serialize discovery coverage and controller reports completion, not verification", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-worker-coverage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [], sdkResults = {};
  let options;
  const report = "Found one literal hit in wide/hit.ts; search coverage was limited.";
  const reader = async (_root, _identity, action, path) => {
    calls.push([action, path]);
    if (action === "list" && path === "linked-scope") throw Object.assign(new Error("Trusted rooted reader denied this path or requested scope."), { code: "HELPER_DENIED" });
    if (action === "list" && path === "slow-scope") throw Object.assign(new Error("Trusted reader timed out."), { code: "HELPER_TIMEOUT" });
    if (action === "list") return Buffer.concat([Buffer.from([0x50, 0x49, 0x46, 0x4c, 1, path === "small" ? 67 : 76]), Buffer.from(path === "small" ? "small/needle-name.ts\0" : "wide/hit.ts\0")]);
    return Buffer.from(path === "wide/hit.ts" ? "first line\nneedle.*" : "ordinary");
  };
  const controller = createHelpers({ cwd: root, models: () => models, resolveModel,
    createFileTools: (cwd, opts) => createHelperFileTools(cwd, { ...opts, reader }),
    openWorker: ({ cwd, model, thinkingLevel, tools }) => createHelperWorker({ cwd, agentDir: root, model: model.model, thinkingLevel, tools, sdk: {
      SettingsManager: { inMemory: () => ({}) }, createExtensionRuntime: () => ({}),
      SessionManager: { inMemory: () => ({ getBranch: () => [{ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: report }] } }] }) },
      createAgentSession: async (registered) => {
        options = registered;
        const invoke = async (name, args) => {
          const payload = await options.customTools.find((tool) => tool.name === name).execute("fixture", args);
          return JSON.parse(payload.content.find((block) => block.type === "text").text);
        };
        return { session: { model: registered.model, thinkingLevel: registered.thinkingLevel, dispose() {},
          async prompt() {
            sdkResults.empty = await invoke("helper_search", { query: "needle", path: "small" });
            sdkResults.partial = await invoke("helper_search", { query: "needle.*", path: "wide" });
            sdkResults.list = await invoke("helper_list", { path: "wide" });
            sdkResults.error = await invoke("helper_search", { query: "needle", path: "../sibling" });
            sdkResults.denied = await invoke("helper_search", { query: "needle", path: "linked-scope" });
            sdkResults.deadline = await invoke("helper_search", { query: "needle", path: "slow-scope" });
            sdkResults.source = await invoke("helper_read", { path: "wide/hit.ts" });
          } } };
      },
    } }),
  });
  controller.setEnabled(true);
  controller.arm("coverage", 0);
  const result = await controller.dispatch([{ id: "verifier", brief: "Find literal text" }], { requestId: "coverage", branch: 0 });
  assert.deepEqual(options.tools, ["helper_read", "helper_list", "helper_search"]);
  assert.deepEqual(options.customTools.map(({ name }) => name), options.tools);
  assert.match(options.customTools.find(({ name }) => name === "helper_search").description, /literal text \(not regex and not filenames\)/);
  assert.match(options.customTools.find(({ name }) => name === "helper_list").description, /Discover project paths/);
  assert.match(options.resourceLoader.getSystemPrompt(), /relative project subtree.*directly read known files/);
  assert.deepEqual(sdkResults.empty, { matches: [], complete: true, scanned: 1 });
  const { guidance, ...partial } = sdkResults.partial;
  assert.deepEqual(partial, {
    matches: [{ path: "wide/hit.ts", line: 2, text: "needle.*" }], complete: false,
    reason: "enumeration-limit", scanned: 1, enumerationLimited: true,
  });
  assert.match(guidance, /read a known file directly/);
  assert.deepEqual(sdkResults.list.paths, ["wide/hit.ts"]);
  assert.equal(sdkResults.list.complete, false);
  assert.equal(sdkResults.list.reason, "enumeration-limit");
  assert.deepEqual(Object.keys(sdkResults.error), ["error"]);
  assert.match(sdkResults.error.error, /relative project subtree/);
  assert.deepEqual(Object.keys(sdkResults.denied), ["error"]);
  assert.match(sdkResults.denied.error, /scope is inaccessible.*reader denied/);
  const { guidance: deadlineGuidance, ...deadline } = sdkResults.deadline;
  assert.deepEqual(deadline, { matches: [], complete: false, reason: "deadline", scanned: 0 });
  assert.match(deadlineGuidance, /read a known file directly/);
  assert.deepEqual(sdkResults.source, { path: "wide/hit.ts", text: "first line\nneedle.*" });
  assert.deepEqual(calls, [["list", "small"], ["read", "small/needle-name.ts"], ["list", "wide"], ["read", "wide/hit.ts"],
    ["list", "wide"], ["list", "linked-scope"], ["list", "slow-scope"], ["read", "wide/hit.ts"]]);
  assert.deepEqual(result, [{ id: "verifier", status: "done", report }]);
  const card = controller.snapshot().cards.verifier;
  assert.equal(card.finding, report);
  assert.deepEqual(card.activity.map(({ coverage }) => coverage), ["complete", "limited", "limited", "error", "error", "limited", undefined]);
});

test("stopped discovery does not publish late coverage or a report", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-chat-worker-late-coverage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entered = deferred(), pending = deferred(), drained = deferred();
  const controller = createHelpers({ cwd: root, models: () => models, resolveModel,
    createFileTools: async () => ({ search: () => { entered.resolve(); return pending.promise; } }),
    openWorker: async ({ tools }) => fakeWorker(async () => {
      await tools.search("needle", "src");
      drained.resolve();
      return "late report";
    }),
  });
  controller.setEnabled(true);
  controller.arm("coverage-stop", 0);
  const result = controller.dispatch([{ id: "scout", brief: "Search source" }], { requestId: "coverage-stop", branch: 0 });
  await entered.promise;
  assert.equal(controller.stop("coverage-stop"), true);
  assert.deepEqual(await result, [{ id: "scout", status: "stopped" }]);
  const stopped = controller.snapshot();
  assert.deepEqual(stopped.cards.scout.activity, [{ kind: "search", query: "needle", path: "src" }]);
  pending.resolve({ complete: false, matches: [], scanned: 1 });
  await drained.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(controller.snapshot(), stopped);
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
