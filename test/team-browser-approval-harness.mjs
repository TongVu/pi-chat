import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerChatExtension } from "../src/index.ts";
import { createAgentTeam, prepareTeamWorkspace } from "../src/agent-team.ts";

const user = content => ({ type: "message", id: randomUUID(), message: { role: "user", content } });
export async function createBrowserTeamHarness(t, { candidateTest, multiplePlans = false, gitFixture = false, pauseBackend = false, unacknowledgedBackend = false, reviewableNoApply = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-browser-team-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = gitFixture ? join(root, "original") : root;
  const checkout = join(repo, "checkout.txt");
  let workspace = join(root, "candidate");
  const seed = gitFixture ? repo : workspace;
  await mkdir(join(seed, "test"), { recursive: true });
  await writeFile(join(seed, "test", "sibling.test.mjs"), `import test from "node:test"; import { appendFile } from "node:fs/promises"; test("sibling never runs", () => appendFile(${JSON.stringify(join(root, "sibling-launch.log"))}, "sibling\\n"));\n`);
  await writeFile(checkout, "original checkout bytes\n");
  const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repo, ...args], { encoding: "utf8", stdio: "pipe" });
  if (gitFixture) {
    git("init");
    git("add", "--", "checkout.txt", "test/sibling.test.mjs");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false", "commit", "-m", "Seed disposable Apply fixture");
  }
  const marker = join(root, "runner-launch.log"), branch = [];
  let clockNow = 0;
  const clockJobs = new Set();
  const clock = {
    now: () => clockNow,
    schedule(callback, delayMs) {
      const job = { at: clockNow + delayMs, callback };
      clockJobs.add(job);
      return () => clockJobs.delete(job);
    },
  };
  const advanceClock = async (ms) => {
    clockNow += ms;
    for (;;) {
      const due = [...clockJobs].filter(({ at }) => at <= clockNow).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      clockJobs.delete(due);
      due.callback();
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const handlers = new Map(), commands = new Map(), tools = new Map(), notices = [], deliveries = [], prompts = [];
  const check = { id: "browser-probe", observe: "The exact named candidate test appends its launch marker and assertion passes", expected: "One host invocation records exactly one pass", disposition: "required",
    selection: { file: "test/browser-approval-fixture.test.mjs", name: "browser fixture executes the bound assertion" } };
  const secondCheck = { id: "browser-probe-two", observe: "The second exact named test independently appends its marker", expected: "The second frozen test is the only second launch", disposition: "required",
    selection: { file: "test/browser-approval-second.test.mjs", name: "second browser fixture executes its bound assertion" } };
  const checks = multiplePlans ? [check, secondCheck] : [check];
  let team;
  registerChatExtension({
    on: (name, handler) => handlers.set(name, handler),
    registerCommand: (name, value) => commands.set(name, value),
    registerFlag() {}, registerTool: value => tools.set(value.name, value), getFlag: () => false,
    getSettings: () => ({}), getCommands: () => [], setSessionName() {}, sendUserMessage() {},
    sendMessage: (message, options) => deliveries.push({ message, options }),
  }, async () => {}, {
    getAgentDir: async () => root,
    createTeam: ({ captureBlocker, captureHandoff, ...options }) => team = createAgentTeam({
      ...options, captureBlocker, captureHandoff, clock,
      resolveRoleSettings: () => ({ model: { provider: "fixture", id: "offline" }, thinkingLevel: "off" }),
      prepare: async ({ workspace: existing }) => {
        if (existing) return existing;
        if (!gitFixture) return { cwd: workspace, head: "fixture-head" };
        const prepared = await prepareTeamWorkspace(repo, root);
        workspace = prepared.cwd;
        return prepared;
      },
      inspectWorkspace: gitFixture ? undefined : async () => ({ files: " M test/browser-approval-fixture.test.mjs", diff: "diff --git a/test/browser-approval-fixture.test.mjs b/test/browser-approval-fixture.test.mjs\n+candidate test\n", truncated: false,
        patchCheck: reviewableNoApply ? undefined : { status: "passed" }, changedFiles: [{ key: "fixture", path: "test/browser-approval-fixture.test.mjs", status: "M", start: 0, end: 92 }] }),
      identifyCandidate: gitFixture ? undefined : async () => {
        const hash = createHash("sha256");
        const walk = async (dir, prefix = "") => {
          for (const name of (await readdir(dir)).sort()) {
            const path = join(dir, name), relative = prefix ? `${prefix}/${name}` : name;
            const stat = await import("node:fs/promises").then(({ lstat }) => lstat(path));
            if (stat.isDirectory()) await walk(path, relative);
            else hash.update(relative).update(await readFile(path));
          }
        };
        await walk(workspace);
        return hash.digest("hex");
      },
      openWorker: async () => {
        let listener;
        return { subscribe(fn) { listener = fn; return () => { listener = undefined; }; }, dispose() {}, async prompt(text) {
          prompts.push(text);
          if (text.includes("Implement the backend")) {
            if (unacknowledgedBackend) return new Promise(() => {});
            if (pauseBackend) {
              listener({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify({ status: "blocked", report: "A concrete product decision is needed." }) }] } });
              return;
            }
            if (gitFixture) await writeFile(join(workspace, "checkout.txt"), "reviewed candidate bytes\n");
            await mkdir(join(workspace, "test"), { recursive: true });
            const body = candidateTest ?? `import test from "node:test"; import assert from "node:assert/strict"; import { appendFile } from "node:fs/promises"; test("browser fixture executes the bound assertion", async () => { await appendFile(${JSON.stringify(marker)}, "launched\\n"); assert.equal(6 * 7, 42); });\n`;
            await writeFile(join(workspace, check.selection.file), body.replaceAll("__LAUNCH_MARKER__", marker));
            if (multiplePlans) await writeFile(join(workspace, secondCheck.selection.file), `import test from "node:test"; import assert from "node:assert/strict"; import { appendFile } from "node:fs/promises"; test(${JSON.stringify(secondCheck.selection.name)}, async () => { await appendFile(${JSON.stringify(join(root, "second-launch.log"))}, "second\\n"); assert.equal(7 * 6, 42); });\n`);
          }
          const isChecks = text.includes('include "acceptanceChecks"');
          listener({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify({ status: "done", report: `Fixture completed ${isChecks ? "planning" : "role"}`, acceptanceChecks: isChecks ? checks : undefined }) }] } });
        } };
      },
    }),
  });
  let terminalCalls = 0;
  const ctx = {
    mode: "tui", isIdle: () => true, getContextUsage: () => undefined, isProjectTrusted: () => true, hasUI: true,
    sessionManager: { getBranch: () => branch, getSessionDir: () => root, getSessionId: () => "browser-session", getSessionName: () => undefined,
      getCwd: () => repo, getSessionFile: () => undefined },
    ui: { notify: message => notices.push(message), setStatus() {}, custom() { terminalCalls++; throw new Error("Browser path must not open terminal approval."); } },
  };
  const teardown = () => handlers.get("session_shutdown")?.({}, ctx);
  t.after(teardown);
  await commands.get("chat").handler("link", ctx);
  const opened = new URL(notices.findLast(text => text.includes("http://127.0.0.1:")).split(": ").at(-1));
  const headers = { Authorization: `Bearer ${opened.hash.slice(1)}`, Origin: opened.origin, "Content-Type": "application/json" };
  const start = async (brief, { activate = true, waitForVerification = true, waitForBackendPrompt = false } = {}) => {
    branch.push(user(`Please delegate this task: ${brief}`));
    await tools.get("pi_chat_delegate").execute("prepare", { action: "prepare", brief }, undefined, undefined, ctx);
    branch.push(user("Start team"));
    await tools.get("pi_chat_delegate").execute("confirm", { action: "confirm" }, undefined, undefined, ctx);
    await waitUntil(() => waitForBackendPrompt ? prompts.some((text) => text.includes("Implement the backend"))
      : waitForVerification ? team.snapshot().verification?.status === "awaiting"
        : team.snapshot().roles.find(({ id }) => id === "backend")?.status === "paused");
    if (activate && waitForVerification) activateVerification();
  };
  const activateVerification = () => {
    const blocker = deliveries.findLast(({ message }) => message.customType === "pi-chat-team-blocker");
    handlers.get("message_end")({ message: { ...blocker.message, role: "custom" } }, ctx);
  };
  const closeListener = () => commands.get("chat").handler("close", ctx);
  const probeListener = () => fetch(`${opened.origin}/api/team`, { headers });
  return { root, repo, git: gitFixture ? git : undefined, get workspace() { return workspace; }, checkout, marker, siblingMarker: join(root, "sibling-launch.log"), secondMarker: join(root, "second-launch.log"), check, checks, secondCheck, team: () => team, branch, handlers, tools, ctx, headers, base: opened.origin, notices, deliveries, prompts, teardown, start, activateVerification, closeListener, probeListener, get terminalCalls() { return terminalCalls; }, advanceClock,
    async reopen({ close = true } = {}) {
      if (close) await closeListener();
      await commands.get("chat").handler("link", ctx);
      const next = new URL(notices.findLast(text => text.includes("http://127.0.0.1:")).split(": ").at(-1));
      return { base: next.origin, headers: { Authorization: `Bearer ${next.hash.slice(1)}`, Origin: next.origin, "Content-Type": "application/json" } };
    },
  };
}
async function waitUntil(predicate) {
  for (let i = 0; i < 200; i++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error("Timed out waiting for fixture Teams verification handoff.");
}
