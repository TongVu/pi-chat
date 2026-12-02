import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHelperFileTools } from "../src/helper-files.ts";

const root = async () => mkdtemp(join(tmpdir(), "pi-chat-helper-budget-"));
const encList = (paths, limited = false) => Buffer.concat([Buffer.from([0x50, 0x49, 0x46, 0x4c, 1, limited ? 76 : 67]), Buffer.from(`${paths.join("\0")}${paths.length ? "\0" : ""}`)]);

test("fractional discovery deadlines pass positive integer execFile timeouts and skip sub-millisecond admission", async () => {
  const dir = await root();
  try {
    let timeoutSeen, spawnCount = 0;
    const nativeExecFile = (_bin, _args, options, callback) => {
      spawnCount++; timeoutSeen = options.timeout;
      const child = new EventEmitter();
      queueMicrotask(() => { callback(null, encList([])); child.emit("close", 0, null); });
      return child;
    };
    const positive = await createHelperFileTools(dir, {
      nativeExecFile, discoveryTimeoutMs: 3.75, monotonicNow: () => 0,
    });
    assert.equal((await positive.list(".")).complete, true);
    assert.equal(timeoutSeen, 3); assert.ok(Number.isInteger(timeoutSeen) && timeoutSeen > 0);

    let subMsCalls = 0;
    const expired = await createHelperFileTools(dir, {
      nativeExecFile: (..._args) => { subMsCalls++; throw new Error("must not spawn with a sub-millisecond timeout"); },
      discoveryTimeoutMs: 10.5, monotonicNow: (() => { const times = [0, 9.75]; return () => times.shift() ?? 9.75; })(),
    });
    const result = await expired.list(".");
    assert.equal(result.complete, false); assert.equal(result.reason, "deadline");
    assert.equal(subMsCalls, 0, "sub-millisecond remainder is rejected before execFile admission");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("three broad searches preserve targeted direct reads; scan reservations settle to actual bytes", async () => {
  const dir = await root();
  try {
    const contents = new Map(Array.from({ length: 60 }, (_, i) => [`src/file-${i}.ts`, `n${i}`]));
    contents.set("src/target-a.ts", "exact-source-a"); contents.set("src/target-b.ts", "exact-source-b");
    let reads = 0, lists = 0;
    const tools = await createHelperFileTools(dir, { reader: async (_r, _i, action, path) => {
      if (action === "list") { lists++; return encList([...contents.keys()].slice(0, 40), true); }
      reads++; if (!contents.has(path)) throw Object.assign(new Error("denied"), { code: "HELPER_DENIED" }); return Buffer.from(contents.get(path));
    } });
    const results = [await tools.search("absent"), await tools.search("absent"), await tools.search("n")];
    assert.equal(lists, 3); assert.equal(results[0].complete, false); assert.equal(results[0].reason, "candidate-limit");
    assert.equal(results[0].scanned, 24, "tiny files are charged by actual bytes after each admitted read");
    assert.ok(results[2].matches.length > 0);
    assert.equal((await tools.read("src/target-a.ts")).text, "exact-source-a");
    assert.equal((await tools.read("src/target-b.ts")).text, "exact-source-b");
    assert.equal(reads, 74);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("complete empty search, partial enumeration and literal-content matches are distinct", async () => {
  const dir = await root();
  try {
    const tools = await createHelperFileTools(dir, { reader: async (_r, _i, action, path) => {
      if (action === "list") return encList(path === "small" ? ["small/a.ts"] : ["wide/name-needle.ts", "wide/hit.ts", ...Array.from({ length: 30 }, (_, i) => `wide/f${i}.ts`)], path !== "small");
      if (path === "small/a.ts") return Buffer.from("nothing here");
      if (path === "wide/hit.ts") return Buffer.from("line\nneedle.* literal\nneedleX");
      return Buffer.from("ordinary");
    } });
    const exhaustive = await tools.search("absent", "small");
    assert.equal(exhaustive.complete, true); assert.deepEqual(exhaustive.matches, []);
    const listed = await tools.list("wide"); assert.equal(listed.complete, false);
    const partial = await tools.search("needle.*", "wide");
    assert.equal(partial.complete, false); assert.equal(partial.matches[0].path, "wide/hit.ts"); assert.equal(partial.matches[0].line, 2);
    assert.match(partial.guidance, /relative project subtree/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("search match ceiling preserves the verified prefix and reports partial coverage", async () => {
  const dir = await root();
  try {
    const tools = await createHelperFileTools(dir, { reader: async (_r, _i, action) => action === "list" ? encList(["src/matches.ts"]) : Buffer.from(Array.from({ length: 50 }, (_, i) => `needle ${i}`).join("\n")) });
    const result = await tools.search("needle", "src");
    assert.equal(result.matches.length, 40); assert.equal(result.matches[0].line, 1);
    assert.equal(result.complete, false); assert.equal(result.reason, "match-limit");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("lexically invalid paths make no calls and exhausted discovery cannot hide an error", async () => {
  const dir = await root();
  try {
    let calls = 0;
    const tools = await createHelperFileTools(dir, { reader: async (_r, _i, action, path) => { calls++; return action === "list" ? encList([]) : Buffer.from(path); } });
    for (let i = 0; i < 60; i++) {
      await assert.rejects(tools.read("../outside")); await assert.rejects(tools.list("/sibling"));
      await assert.rejects(tools.search("x", "~/.m2")); await assert.rejects(tools.read("src\\bad")); await assert.rejects(tools.read("C:/sibling/file.ts"));
      await assert.rejects(tools.read("src/.git/config")); await assert.rejects(tools.read("src/nested-secret/file"));
    }
    assert.equal(calls, 0);
    assert.equal((await tools.read("src/ok.ts")).text, "src/ok.ts");
    for (let i = 0; i < 7; i++) await tools.list(".");
    await tools.search("x");
    await assert.rejects(tools.list("."), /Discovery budget exhausted/);
    assert.equal(calls, 9);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("direct reads reserve before I/O, settle small data, and do not charge busy admission", async () => {
  const dir = await root();
  try {
    let calls = 0, first = true;
    const tools = await createHelperFileTools(dir, { reader: async (_r, _i, action) => {
      calls++;
      if (first) { first = false; throw Object.assign(new Error("busy"), { code: "HELPER_BUSY" }); }
      return Buffer.from(action === "read" ? "x" : "");
    } });
    await assert.rejects(tools.read("src/one.ts"), /busy/);
    for (let i = 0; i < 48; i++) await tools.read(`src/${i}.ts`);
    await assert.rejects(tools.read("src/extra.ts"), /48 successful reads/);
    assert.equal(calls, 49, "busy admission did not consume an attempt or successful-read slot");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("bounded definitive-denial cache prevents repeated link attempts from blocking valid reads", async () => {
  const dir = await root();
  try {
    let calls = 0;
    const tools = await createHelperFileTools(dir, { reader: async (_r, _i, _action, path) => {
      calls++;
      if (path === "src/link.ts") throw Object.assign(new Error("rooted link denial"), { code: "HELPER_DENIED" });
      return Buffer.from("valid source");
    } });
    await assert.rejects(tools.read("src/link.ts"), { code: "HELPER_DENIED" });
    for (let i = 0; i < 70; i++) await assert.rejects(tools.read("src/link.ts"), /previously denied/);
    assert.equal((await tools.read("src/valid.ts")).text, "valid source");
    assert.equal(calls, 2, "only the first denial and valid read reached the trusted reader");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("direct byte reservation blocks excess near-limit I/O before calling the reader and resets per job", async () => {
  const dir = await root();
  try {
    let calls = 0;
    const reader = async (_r, _i, action) => { calls++; return action === "list" ? encList([]) : Buffer.alloc(96 * 1024); };
    const firstJob = await createHelperFileTools(dir, { reader });
    for (let i = 0; i < 5; i++) await firstJob.read(`src/large-${i}.ts`);
    await assert.rejects(firstJob.read("src/blocked.ts"), /Direct-read budget exhausted/);
    assert.equal(calls, 5, "the next native read was not admitted");
    const freshJob = await createHelperFileTools(dir, { reader });
    await freshJob.read("src/fresh.ts");
    assert.equal(calls, 6, "a fresh job receives its own byte allowance");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("trusted-reader attempt ceiling bounds distinct denied paths and stale list framing fails closed", async () => {
  const dir = await root();
  try {
    let calls = 0;
    const tools = await createHelperFileTools(dir, { reader: async (_r, _i, action) => {
      calls++;
      if (action === "list") return Buffer.from("stale-unversioned-output");
      throw Object.assign(new Error("path denial"), { code: "HELPER_DENIED" });
    } });
    for (let i = 0; i < 64; i++) await assert.rejects(tools.read(`src/denied-${i}.ts`));
    await assert.rejects(tools.read("src/denied-65.ts"), /attempt ceiling/);
    assert.equal(calls, 64);
    await assert.rejects(tools.list("."), /protocol mismatch.*rebuild/i);
    assert.equal(calls, 65);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("scan byte reservations settle on success, cap one search and the whole job, and preserve exhaustive coverage semantics", async () => {
  const dir = await root();
  try {
    let reads = 0, lists = 0;
    const large = Buffer.alloc(96 * 1024, 0x78);
    const tools = await createHelperFileTools(dir, { reader: async (_r, _i, action, path) => {
      if (action === "list") { lists++; return encList(Array.from({ length: 24 }, (_, i) => `${path}/f${i}.ts`)); }
      reads++; return large;
    } });
    const first = await tools.search("absent", "src");
    assert.equal(first.reason, "scan-byte-limit"); assert.equal(first.scanned, 10); assert.equal(reads, 10);
    for (let i = 0; i < 3; i++) {
      const result = await tools.search("absent", `job${i}`);
      assert.equal(result.reason, "scan-byte-limit"); assert.equal(result.scanned, 10);
    }
    const jobLimited = await tools.search("absent", "job-final");
    assert.equal(jobLimited.reason, "scan-byte-limit"); assert.equal(jobLimited.scanned, 2);
    assert.equal(jobLimited.complete, false);
    assert.equal(reads, 42, "four 10-read scans plus two reads exhaust the job reservation allowance");
    const retry = await tools.search("absent", "job-retry");
    assert.equal(retry.reason, "scan-byte-limit"); assert.equal(retry.scanned, 0);
    assert.equal(lists, 5, "job exhaustion is reported before another enumeration");
    assert.equal(reads, 42, "an exhausted job cannot start more scan reads");
    const listed = await tools.list("known");
    assert.equal(listed.complete, true); assert.equal(lists, 6, "list remains independently available");
    assert.equal((await tools.read("src/direct.ts")).text.length, 96 * 1024);
    assert.equal(reads, 43, "direct access remains independent from scan exhaustion");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("oversized candidates stop scanning with an explicit reason and keep prior hits", async () => {
  const dir = await root();
  try {
    let reads = 0;
    const tools = await createHelperFileTools(dir, { reader: async (_r, _i, action) => {
      if (action === "list") return encList(["src/hit.ts", "src/large.ts", "src/later.ts"]);
      reads++; return reads === 1 ? Buffer.from("needle") : Buffer.alloc(96 * 1024 + 1);
    } });
    const result = await tools.search("needle", "src");
    assert.equal(result.reason, "oversize-file"); assert.equal(result.complete, false);
    assert.equal(result.matches.length, 1); assert.equal(reads, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("unreadable paths make search partial and inaccessible scopes fail rather than report no-match", async () => {
  const dir = await root();
  try {
    const tools = await createHelperFileTools(dir, { reader: async (_r, _i, action, path) => {
      if (action === "list") {
        if (path === "missing") throw Object.assign(new Error("no scope"), { code: "HELPER_DENIED" });
        return encList(["src/denied.ts", "src/ordinary.ts"]);
      }
      if (path.endsWith("denied.ts")) throw Object.assign(new Error("link/private denial"), { code: "HELPER_DENIED" });
      return Buffer.from("no match");
    } });
    const partial = await tools.search("needle", "src");
    assert.equal(partial.complete, false); assert.equal(partial.reason, "inaccessible-file");
    await assert.rejects(tools.search("needle", "missing"), /inaccessible or secure enumeration failed closed/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("process-wide reader limit rejects the fifth operation without queueing and reuses slots after settlement", async () => {
  const dir = await root();
  try {
    const pending = []; let started = 0, active = 0, maximum = 0;
    const reader = async (_r, _i, action) => {
      started++; active++; maximum = Math.max(maximum, active);
      return new Promise(resolve => pending.push(value => { active--; resolve(action === "read" ? Buffer.from(value) : encList([])); }));
    };
    const controllers = Array.from({ length: 5 }, () => new AbortController());
    const jobs = await Promise.all(controllers.map(controller => createHelperFileTools(dir, { reader, signal: controller.signal })));
    const runs = jobs.slice(0, 4).map((tools, i) => tools.read(`src/${i}.ts`));
    controllers[0].abort(new Error("cancelled while native work is settling"));
    await assert.rejects(jobs[4].read("src/fifth.ts"), /busy/);
    assert.equal(started, 4); assert.equal(maximum, 4, "cancelled-but-unsettled work retains its reader slot");
    pending[0]("late"); await assert.rejects(runs[0], /cancelled while native work is settling/);
    const otherRuns = Promise.all(runs.slice(1));
    const fifth = jobs[4].read("src/fifth.ts");
    assert.equal(started, 5);
    for (let i = 1; i < 5; i++) pending[i]("ok");
    await Promise.all([otherRuns, fifth]);
    assert.equal(active, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("native execFile adapter retains slot until close after abort and ignores cancelled output", async () => {
  const dir = await root();
  try {
    const children = [];
    const nativeExecFile = (_binary, args, options, callback) => {
      const child = new EventEmitter();
      const record = { args, options, callback, child };
      children.push(record);
      options.signal?.addEventListener("abort", () => {
        const error = Object.assign(new Error("aborted"), { name: "AbortError", code: "ABORT_ERR" });
        callback(error, Buffer.from([0x50, 0x49, 0x46, 0x52, 1, ...Buffer.from("late secret")]));
      }, { once: true });
      return child;
    };
    const abort = new AbortController();
    const controls = [abort, ...Array.from({ length: 5 }, () => new AbortController())];
    const jobs = await Promise.all(controls.map(controller => createHelperFileTools(dir, { signal: controller.signal, nativeExecFile })));
    const firstFour = jobs.slice(0, 4).map((tools, i) => tools.read(`src/${i}.ts`));
    assert.equal(children.length, 4);
    abort.abort(new Error("cancelled")); // callback is delivered now; child close is deliberately delayed.
    await assert.rejects(jobs[4].read("src/fifth.ts"), /busy/);
    assert.equal(children.length, 4, "no fifth native child starts before cancelled child's close");
    children[0].child.emit("close", null, "SIGKILL");
    await assert.rejects(firstFour[0], /cancelled/);
    const fifth = jobs[4].read("src/fifth.ts");
    assert.equal(children.length, 5, "the slot becomes reusable only after close");
    children[4].callback(null, Buffer.concat([Buffer.from([0x50, 0x49, 0x46, 0x52, 1]), Buffer.from("fixture source")]));
    let fifthSettled = false; fifth.then(() => { fifthSettled = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fifthSettled, false, "a successful callback alone cannot release the slot or settle the read");
    await assert.rejects(jobs[5].read("src/probe.ts"), /busy/);
    assert.equal(children.length, 5);
    children[4].child.emit("close", 0, null);
    assert.equal((await fifth).text, "fixture source");
    for (let i = 1; i < 4; i++) {
      children[i].callback(null, Buffer.concat([Buffer.from([0x50, 0x49, 0x46, 0x52, 1]), Buffer.from("ok")]));
      children[i].child.emit("close", 0, null);
    }
    assert.equal((await Promise.all(firstFour.slice(1))).length, 3);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("enumeration and scan reads receive one decreasing monotonic discovery deadline", async () => {
  const dir = await root();
  try {
    const timeouts = [];
    const tools = await createHelperFileTools(dir, { reader: async (_r, _i, action, _path, _signal, timeout) => {
      timeouts.push(timeout);
      if (action === "list") { await new Promise(resolve => setTimeout(resolve, 80)); return encList(["src/a.ts", "src/b.ts"]); }
      await new Promise(resolve => setTimeout(resolve, 50)); return Buffer.from("ordinary");
    } });
    const result = await tools.search("absent", "src");
    assert.equal(result.complete, true);
    assert.equal(timeouts.length, 3);
    assert.ok(timeouts[0] <= 4000 && timeouts[0] > 3900);
    assert.ok(timeouts[1] < timeouts[0] && timeouts[2] < timeouts[1], "each call receives remaining time, not a reset four seconds");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("busy discovery admission is not queued or charged; late cancelled results are ignored", async () => {
  const dir = await root();
  try {
    const controller = new AbortController();
    let resolveList, calls = 0;
    const tools = await createHelperFileTools(dir, { signal: controller.signal, reader: async (_r, _i, action) => {
      calls++;
      if (action === "list") return new Promise(resolve => { resolveList = resolve; });
      return Buffer.from("source");
    } });
    const pending = tools.list(".");
    await assert.rejects(tools.search("x", "."), /already active/);
    assert.equal(calls, 1, "busy discovery was rejected without queuing or enumerating");
    controller.abort(new Error("cancelled"));
    resolveList(encList(["src/late.ts"]));
    await assert.rejects(pending, /cancelled/);
    assert.equal(calls, 1, "late paths did not trigger scans");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("systemic reader failure stops scanning after preserving verified matches", async () => {
  const dir = await root();
  try {
    let fileCalls = 0;
    const tools = await createHelperFileTools(dir, { reader: async (_r, _i, action) => {
      if (action === "list") return encList(["src/a.ts", "src/b.ts", "src/c.ts"]);
      fileCalls++; if (fileCalls === 1) return Buffer.from("needle");
      throw Object.assign(new Error("root revalidation failed"), { code: "HELPER_SYSTEMIC" });
    } });
    const result = await tools.search("needle", "src");
    assert.equal(result.complete, false); assert.equal(result.reason, "reader-failure");
    assert.equal(result.matches.length, 1); assert.equal(fileCalls, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
