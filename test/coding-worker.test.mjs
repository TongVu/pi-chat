import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCodingWorker } from "../src/coding-worker.ts";
import { prepareCodingWorkspace } from "../src/coding-sandbox.ts";

const linux = process.platform === "linux";
const fakeWorkspace = (overrides = {}) => ({ head: "source-head", omitted: 0, close: async () => {}, patch: async () => ({}), ...overrides });
async function until(check) {
  for (let i = 0; i < 100; i++) { if (check()) return; await delay(10); }
  assert.fail("Worker state did not settle");
}

test("start returns while the coding worker is running; Main can work before collecting", { skip: !linux }, async () => {
  const entered = Promise.withResolvers(), report = Promise.withResolvers();
  let closed = 0;
  const worker = createCodingWorker({ cwd: "/fixture", prepare: async () => fakeWorkspace({
    patch: async () => ({ patch: "verified fixture patch" }), close: async () => { closed++; },
  }), openWorker: async () => ({ run: () => { entered.resolve(); return report.promise; }, abort() {}, dispose() {} }) });
  await assert.rejects(worker.start("don't start automatically"), /Enable/);
  worker.setEnabled(true);
  const mainSignal = new AbortController();
  const started = await worker.start("Change the independent fixture", mainSignal.signal);
  await entered.promise;
  mainSignal.abort(); // Main's tool/turn lifetime does not own a launched job.
  assert.equal(started.state, "working");
  assert.equal(worker.collect(started.id).state, "working", "collection while busy does not wait");
  const mainWork = [1, 2, 3].reduce((a, b) => a + b);
  assert.equal(mainWork, 6);
  await assert.rejects(worker.start("duplicate"), /already has/);
  report.resolve({ report: "I edited the independent fixture", usage: { totalTokens: 12 } });
  await until(() => !worker.snapshot().busy);
  assert.equal(closed, 1);
  assert.equal(worker.snapshot().patch, undefined, "monitor polling does not include the patch");
  const collected = worker.collect(started.id);
  assert.equal(collected.state, "done");
  assert.equal(collected.patch, "verified fixture patch");
  assert.equal(collected.usage.totalTokens, 12);
  assert.equal(worker.collect(started.id).usage, undefined);
});

test("stopping a coding job aborts and discards its late worker result", { skip: !linux }, async () => {
  const opening = Promise.withResolvers();
  let closed = 0, disposed = 0, ran = 0;
  const worker = createCodingWorker({ cwd: "/fixture", prepare: async () => fakeWorkspace({ close: async () => { closed++; } }),
    openWorker: () => opening.promise });
  worker.setEnabled(true);
  const started = await worker.start("don't run after Stop");
  assert.equal(worker.stop("wrong-job"), false);
  assert.equal(worker.stop(started.id), true);
  opening.resolve({ run() { ran++; }, abort() {}, dispose() { disposed++; } });
  await until(() => !worker.snapshot().busy && disposed === 1);
  assert.equal(closed, 1);
  assert.equal(ran, 0);
  assert.equal(worker.collect(started.id).state, "stopped");
  worker.invalidate();
  assert.throws(() => worker.collect(started.id), /no longer available/);
});

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();

test("real Bubblewrap worker edits a tracked dirty snapshot of a linked worktree without live files, credentials or network", { skip: !linux, timeout: 20_000 }, async (t) => {
  try { await access("/usr/bin/bwrap"); } catch { return t.skip("/usr/bin/bwrap not installed"); }
  const dir = await mkdtemp("/tmp/pi-chat-coding-test-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "repo"), linked = join(dir, "worktree"), sentinel = join(dir, "host-only");
  await mkdir(root);
  await writeFile(sentinel, "host only");
  git(root, "init", "-q");
  await writeFile(join(root, "task.js"), "export const route = 'base';\n");
  await writeFile(join(root, ".env"), "private fixture");
  await symlink(sentinel, join(root, "link"));
  git(root, "add", "-f", ".");
  git(root, "-c", "user.name=Test", "-c", "user.email=test@invalid", "commit", "-qm", "Base");
  git(root, "worktree", "add", "--detach", linked);
  await writeFile(join(root, ".git", "monitor-probe"), "#!/bin/sh\ntouch /workspace/unexpected-hook-output\n", { mode: 0o700 });
  git(root, "config", "core.fsmonitor", "/origin-git/monitor-probe");
  await writeFile(join(linked, "task.js"), "export const route = 'dirty-at-launch';\n");
  await writeFile(join(linked, "new-untracked.txt"), "do not copy automatically");
  const listener = createServer((conn) => conn.end());
  await new Promise((resolve, reject) => { listener.once("error", reject); listener.listen(0, "127.0.0.1", resolve); });
  t.after(() => listener.close());
  const env = process.env.PI_CHAT_CODING_HOST_ONLY;
  process.env.PI_CHAT_CODING_HOST_ONLY = "host credential fixture";
  t.after(() => { if (env === undefined) delete process.env.PI_CHAT_CODING_HOST_ONLY; else process.env.PI_CHAT_CODING_HOST_ONLY = env; });
  const abort = new AbortController();
  let workspace;
  try { workspace = await prepareCodingWorkspace(linked, abort.signal); }
  catch (error) { if (/bwrap:.*(namespace|permission|operation not permitted)/i.test(error.message)) return t.skip(error.message); throw error; }
  t.after(() => workspace.close());
  assert.equal(workspace.head, git(linked, "rev-parse", "HEAD"));
  assert.equal(workspace.omitted, 2);
  const isolation = await workspace.shell(`set -eu; test "$PWD" = /workspace; test -z "\${PI_CHAT_CODING_HOST_ONLY-}";
    test ! -e /source; test ! -e /origin-git; test ! -e '${sentinel}'; test ! -e /home; test ! -e /run;
    test ! -e .env; test ! -e link; test ! -e new-untracked.txt; test ! -e unexpected-hook-output; test -z "$(git remote -v)";
    grep -q dirty-at-launch task.js;
    node -e 'require("node:net").connect(${listener.address().port}, "127.0.0.1").once("connect", () => process.exit(1)).once("error", () => process.exit(0))'`);
  assert.equal(isolation.exitCode, 0, JSON.stringify(isolation));
  assert.equal((await workspace.shell("printf \"export const route = 'worker';\\n\" > task.js; node --check task.js")).exitCode, 0);
  const result = await workspace.patch();
  assert.match(result.patch, /-export const route = 'dirty-at-launch';\n\+export const route = 'worker';/);
  execFileSync("git", ["-C", linked, "-c", "core.fsmonitor=false", "apply", "--check"], { input: result.patch });
  assert.match(await readFile(join(linked, "task.js"), "utf8"), /dirty-at-launch/);
  const pending = workspace.shell("sleep 300");
  await delay(50);
  abort.abort();
  assert.equal((await pending).error, "Cancelled");
});
