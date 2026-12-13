import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate as turn, setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { assistTeamStaleEdit, createAgentTeam, identifyTeamCandidate, inspectTeamWorkspace, prepareTeamWorkspace, resolveTeamModel, teamModelChoices, teamRoleDefaults, teamThinkingLevel, teamWritePath } from "../src/agent-team.ts";
import { teamHandoffType, teamReportType } from "../src/chat-transcript.ts";
import { createTeamBrowserApproval } from "../src/team-browser-approval.ts";
import { createHelpers } from "../src/helpers.ts";
import { startChatServer } from "../src/server.ts";
import { renderMarkdown } from "../src/markdown.ts";
import { startChatPage } from "../web/app.js";
import { mountAgentTeam } from "../web/chat/team.js";
import { mountTranscript } from "../web/chat/transcript.js";

test("the model resolver validates exact model and effort pairs without substituting a model", () => {
  const sol = { provider: "openai", id: "gpt-6.2-sol" };
  const luna = { provider: "openai", id: "gpt-6-luna" };
  assert.deepEqual(teamRoleDefaults, {
    architect: { model: "openai/gpt-6.2-sol", effort: "medium" },
    backend: { model: "openai/gpt-6-luna", effort: "high" },
    frontend: { model: "openai/gpt-6-luna", effort: "high" },
    testLead: { model: "openai/gpt-6.2-sol", effort: "medium" },
  });
  assert.deepEqual(teamModelChoices([sol, luna], (model) => model === sol ? ["low", "medium"] : ["medium", "high"]), [
    { key: "openai/gpt-6.2-sol", label: "gpt-6.2-sol (openai)", efforts: ["low", "medium"] },
    { key: "openai/gpt-6-luna", label: "gpt-6-luna (openai)", efforts: ["medium", "high"] },
  ]);
  assert.equal(teamThinkingLevel, "high");
  assert.equal(resolveTeamModel([sol, luna], () => ["medium", "high"], "openai/gpt-6-luna", "high"), luna);
  assert.throws(() => resolveTeamModel([sol], () => ["medium"], "openai/gpt-6-luna", "high"), /unavailable/);
  assert.throws(() => resolveTeamModel([luna], () => ["medium"], "openai/gpt-6-luna", "high"), /not supported/);
});

test("role settings can change only before start and are applied to that role's worker", async () => {
  const choices = [
    { key: "openai/gpt-6.2-sol", label: "Sol", efforts: ["medium"] },
    { key: "openai/gpt-6-luna", label: "Luna", efforts: ["high"] },
  ];
  const { team, calls } = mockTeam({ modelChoices: choices, resolveRoleSettings: (role, selected) => {
    const choice = choices.find(({ key }) => key === selected.model);
    if (!choice) throw new Error(`Model ${selected.model} unavailable.`);
    if (!choice.efforts.includes(selected.effort)) throw new Error(`${selected.effort} unsupported for ${selected.model}.`);
    return { model: { provider: "openai", id: selected.model.split("/")[1] }, thinkingLevel: selected.effort };
  } });
  assert.deepEqual(team.snapshot().settings.architect, { model: "openai/gpt-6.2-sol", effort: "medium" });
  assert.deepEqual(team.snapshot().settings.backend, { model: "openai/gpt-6-luna", effort: "high" });
  assert.match(team.updateSettings("architect", { model: "openai/nope", effort: "medium" }).roles.find(({ id }) => id === "architect").settingsFallback, /Using role defaults.*unavailable/);
  assert.match(team.updateSettings("architect", { model: "openai/gpt-6-luna", effort: "medium" }).roles.find(({ id }) => id === "architect").settingsFallback, /Using role defaults.*unsupported/);
  assert.deepEqual(team.snapshot().settings.architect, teamRoleDefaults.architect);
  team.updateSettings("architect", { model: "openai/gpt-6-luna", effort: "high" });
  assert.deepEqual(team.snapshot().roles.find(({ id }) => id === "architect").model, "openai/gpt-6-luna");
  assert.equal(team.snapshot().roles.find(({ id }) => id === "architect").settingsFallback, undefined);
  team.start("Run the task");
  await turn();
  assert.equal(calls[0].model.id, "gpt-6-luna");
  assert.equal(calls[0].thinkingLevel, "high");
  assert.throws(() => team.updateSettings("backend", { effort: "medium" }), /only be changed before/);
  team.close();
});

test("start revalidates role defaults and never substitutes an arbitrary model", async (t) => {
  const unavailable = new Set();
  const { team, calls } = mockTeam({ resolveRoleSettings: (role, { model, effort }) => {
    if (role === "architect" && unavailable.has(model)) throw new Error(`${model} unavailable`);
    return { model: { id: model }, thinkingLevel: effort };
  } });
  t.after(team.close);
  team.updateSettings("architect", { model: "custom/custom-model", effort: "medium" });
  unavailable.add("custom/custom-model");
  unavailable.add(teamRoleDefaults.architect.model);
  assert.throws(() => team.start("Test unavailable defaults"), /Software architect settings and defaults are unavailable/);
  assert.equal(team.snapshot().phase, "idle");
  assert.equal(team.snapshot().settings.architect.model, "custom/custom-model");
  assert.equal(calls.length, 0);
  unavailable.delete(teamRoleDefaults.architect.model);
  team.start("Use the restored Architect default");
  await until(() => calls.length === 1, "worker did not start");
  assert.equal(calls[0].model.id, teamRoleDefaults.architect.model);
  assert.match(team.snapshot().roles.find(({ id }) => id === "architect").settingsFallback, /Using role defaults/);
});

const paths = { cwd: "/tmp/shared-team", head: "base" };
const apiPatch = "diff --git a/api.js b/api.js\nindex 1..2 100644\n--- a/api.js\n+++ b/api.js\n@@ -1,2 +1,3 @@\n--- old content\n+++ new content\n context survives\n+<img src=x>\n";
const uiPatch = "diff --git a/ui.js b/ui.js\nnew file mode 100644\n--- /dev/null\n+++ b/ui.js\n@@ -0,0 +1 @@\n+UI file content\n";
const emptyPatch = "diff --git a/dev/null b/empty.txt\nnew file mode 100644\nindex 0000000..e69de29\n";
const exampleDiff = apiPatch + uiPatch + emptyPatch;
const exampleChanges = { files: " M api.js\n?? ui.js\n?? empty.txt", diff: exampleDiff, truncated: false, patchCheck: { status: "passed" }, changedFiles: [
  { key: "api", path: "api.js", status: "M", start: 0, end: apiPatch.length },
  { key: "ui", path: "ui.js", status: "?", start: apiPatch.length, end: apiPatch.length + uiPatch.length },
  { key: "empty", path: "empty.txt", status: "?", start: apiPatch.length + uiPatch.length, end: exampleDiff.length },
] };
const checks = [{ id: "result", observe: "The result panel test asserts the required status is shown exactly once", expected: "The required status is shown exactly once", disposition: "required", selection: { file: "test/result.test.mjs", name: "result panel shows required status exactly once" } }];
const passing = [{ id: "result", status: "pass", details: "Opened the fixture result panel: the required status appeared once." }];
async function verifyFixture(team) {
  await until(() => team.snapshot().verification?.status === "awaiting", "verification pause did not open");
  await team.submitEvidence(team.snapshot().verification.binding, passing, () => true);
}
function mockTeam({ prepare = async ({ workspace }) => workspace ?? paths, saveAttachments, inspectWorkspace = async () => exampleChanges, identifyCandidate = async () => "mock-candidate", modelChoices, resolveRoleSettings, captureHandoff, captureBlocker, assistStaleEdit } = {}) {
  const calls = [];
  const disposed = [];
  let openedWorkers = 0;
  const team = createAgentTeam({ prepare, saveAttachments, inspectWorkspace, identifyCandidate, modelChoices, resolveRoleSettings, captureHandoff, captureBlocker, assistStaleEdit, openWorker: async (opts) => {
    const worker = ++openedWorkers;
    let listener, resolve;
    const abort = () => { resolve?.(); return Promise.resolve(); };
    return {
      subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
      dispose() { disposed.push(opts); void abort(); },
      abort,
      prompt(text, options) {
        return new Promise((done, reject) => {
          resolve = done;
          calls.push({ ...opts, worker, text, options, settle: done, reject,
            event: (event) => listener(event),
            finish(status, report, acceptanceChecks = status === "done" && text.includes('include "acceptanceChecks"') ? checks : undefined) {
              listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify({ status, report, acceptanceChecks }) }] } });
              resolve();
            },
          });
        });
      },
    };
  } });
  return { team, calls, disposed };
}

test("Teams pauses with a sanitized worker error category", async (t) => {
  const privateText = "private-provider-payload";
  const cases = [
    ["access denied", { errorMessage: `OpenAI (401): ${privateText}` }, /provider denied .*HTTP 401/],
    ["rate limit", { errorMessage: `429: ${privateText}` }, /rate or usage limit .*HTTP 429/],
    ["provider timeout", { errorMessage: `OpenAI (504): ${privateText}` }, /provider reported a timeout .*HTTP 504/],
    ["transport timeout", { diagnostics: [{ error: { code: "ETIMEDOUT", message: privateText } }] }, /Pi reported a timeout/],
    ["provider server error", { errorMessage: `OpenAI (503): ${privateText}` }, /provider reported a server error .*HTTP 503/],
    ["provider rejection", { errorMessage: `OpenAI (400): ${privateText}` }, /provider rejected .*HTTP 400/],
    ["unknown error", { errorMessage: `${privateText} mentions HTTP 429` }, /No supported error category/],
    ["aborted", { stopReason: "aborted", errorMessage: `401: ${privateText}` }, /turn was aborted/],
    ["prompt rejected", null, /did not return a completed turn/],
  ];
  for (const [name, details, expected] of cases) {
    await t.test(name, async (subtest) => {
      const blockers = [];
      const { team, calls } = mockTeam({ captureBlocker: () => (blocker) => !!blockers.push(blocker) });
      subtest.after(team.close);
      team.start("Plan a change");
      await until(() => calls.length === 1, "worker did not start");
      if (details) {
        calls[0].event({ type: "message_end", message: { role: "assistant", stopReason: "error",
          content: [{ type: "text", text: privateText }], ...details } });
        calls[0].settle();
      } else calls[0].reject(new Error(privateText));
      await until(() => blockers.length === 1, "worker failure did not pause the team");
      const snapshot = team.snapshot("architect");
      const architect = snapshot.roles.find(({ id }) => id === "architect");
      assert.equal(architect.status, "paused");
      assert.match(architect.report, expected);
      assert.equal(blockers[0].report, architect.report);
      assert.doesNotMatch(JSON.stringify([snapshot, blockers]), /private-provider-payload/);
      assert.equal(calls.length, 1, "a worker error must not advance or automatically retry the stage");
    });
  }
});

const minute = 60_000;
function replayClock() {
  let now = 0;
  const timers = new Set();
  return {
    now: () => now,
    pending: () => [...timers],
    schedule(callback, delayMs) {
      const timer = { at: now + delayMs, callback };
      timers.add(timer);
      return () => timers.delete(timer);
    },
    elapseWithoutCallbacks(minutes) { now += minutes * minute; },
    advance(minutes) {
      const end = now + minutes * minute;
      for (;;) {
        const next = [...timers].filter(({ at }) => at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = Math.max(now, next.at);
        timers.delete(next);
        next.callback();
      }
      now = end;
    },
  };
}

function watchdogReplay(cwd, { prepare = async () => ({ cwd, head: "base" }), separateIdle = false, settleOnDispose = true } = {}) {
  const clock = replayClock(), prompts = [], aborts = [], idleWaits = [], blockers = [];
  const team = createAgentTeam({
    clock,
    prepare,
    inspectWorkspace: async () => exampleChanges,
    identifyCandidate: async () => "watchdog-candidate",
    resolveRoleSettings: (role) => ({ model: { id: role } }),
    captureBlocker: () => (blocker) => !!blockers.push(blocker),
    openWorker: async ({ model, writable }) => {
      let listener, active;
      return {
        subscribe(fn) {
          listener = fn;
          return () => { if (listener === fn) listener = undefined; };
        },
        prompt(text) {
          const event = listener; // Retain the dispatch's listener even after unsubscribe.
          return new Promise((resolve) => {
            active = {
              role: model.id, writable, text, event, resolve,
              finish(report) {
                event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify(report) }] } });
                resolve();
              },
            };
            prompts.push(active);
          });
        },
        abort() {
          return new Promise((resolve, reject) => aborts.push({ prompt: active, at: clock.now(), resolve, reject }));
        },
        ...(separateIdle && { waitForIdle() {
          return new Promise((resolve, reject) => idleWaits.push({ prompt: active, resolve, reject }));
        } }),
        dispose() {
          if (!settleOnDispose) return;
          active?.resolve();
          for (const abort of aborts) if (abort.prompt === active) abort.resolve();
          for (const wait of idleWaits) if (wait.prompt === active) wait.resolve();
        },
      };
    },
  });
  return { team, clock, prompts, aborts, idleWaits, blockers };
}

async function replayUntil(condition, message) {
  for (let i = 0; i < 5000; i++) {
    if (condition()) return;
    await turn();
  }
  assert.fail(message);
}

function replayToolStart(prompt, toolName, toolCallId, args) {
  prompt.event({ type: "tool_execution_start", toolName, toolCallId, args });
}

function replayToolResult(prompt, toolName, toolCallId, text) {
  prompt.event({ type: "tool_execution_end", toolName, toolCallId, isError: false, result: { content: [{ type: "text", text }] } });
}

test("Teams watchdog keeps progressing workers alive past the original deadline", async (t) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-team-watchdog-")));
  const { team, clock, prompts, aborts, blockers } = watchdogReplay(cwd);
  t.after(async () => { team.close(); await rm(cwd, { recursive: true, force: true }); });
  const stages = [
    ["architect", "design"], ["testLead", "checks"],
    ["backend", "backend"], ["frontend", "frontend"], ["architect", "review"],
  ];
  for (const [, stage] of stages) await writeFile(join(cwd, `${stage}.txt`), `The agreed ${stage} contract is recorded here.\n`);
  team.start("Implement and review the agreed change");
  for (const [i, [role, stage]] of stages.entries()) {
    await replayUntil(() => prompts[i], `${stage} did not dispatch`);
    const prompt = prompts[i];
    assert.equal(prompt.role, role);
    assert.equal(prompt.writable, role === "backend" || role === "frontend");
    clock.advance(4);
    const path = `${stage}.txt`;
    const contents = await readFile(join(cwd, path), "utf8");
    if (stage === "review") {
      replayToolStart(prompt, "grep", "review-search", { pattern: "contract", path: "." });
      replayToolResult(prompt, "grep", "review-search", `${path}:1: ${contents.trimEnd()}`);
    } else {
      replayToolStart(prompt, "read", `read-${stage}`, { path });
      replayToolResult(prompt, "read", `read-${stage}`, contents);
    }
    await turn();
    if (prompt.writable) {
      clock.advance(4);
      const changed = `The ${stage} implementation now meets its contract.\n`;
      replayToolStart(prompt, "team_write", `write-${stage}`, { path, content: changed });
      await writeFile(join(cwd, path), changed);
      replayToolResult(prompt, "team_write", `write-${stage}`, `Successfully wrote ${Buffer.byteLength(changed)} bytes to ${path}`);
      await turn();
      clock.advance(2);
    } else clock.advance(6);
    assert.equal(aborts.length, 0, `${stage} aborted at the original 10-minute cutoff despite new workspace evidence at minute 4`);
    // For writers, advance beyond even the read's renewed deadline: the edit must renew too.
    clock.advance(prompt.writable ? 5 : 1);
    assert.equal(aborts.length, 0, `${stage} aborted before its latest meaningful result expired`);
    assert.equal(blockers.length, 0);
    prompt.finish({ status: "done", report: `${stage} complete`,
      ...(stage === "checks" && { acceptanceChecks: checks }),
    });
  }
  await replayUntil(() => blockers.length, "review did not advance to candidate-bound verification");
  assert.equal(prompts.length, stages.length);
  assert.equal(blockers.length, 1);
  assert.equal(blockers[0].stage, "verify");
  assert.equal(blockers[0].verification.binding.candidateId, "watchdog-candidate");
  assert.equal(team.snapshot().verification.status, "awaiting");
  assert.equal(team.snapshot().applyToken, undefined);
});

async function makeWatchdogReplay(t, options) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-team-watchdog-")));
  const replay = watchdogReplay(cwd, options);
  t.after(async () => { replay.team.close(); await rm(cwd, { recursive: true, force: true }); });
  return { ...replay, cwd };
}

async function replayRead({ cwd }, prompt, path, id, offset) {
  replayToolStart(prompt, "read", id, { path, ...(offset && { offset }) });
  const text = await readFile(join(cwd, path), "utf8");
  replayToolResult(prompt, "read", id, offset ? text.split("\n").slice(offset - 1).join("\n") : text);
}

async function replayWrite({ cwd }, prompt, path, id, content) {
  replayToolStart(prompt, "team_write", id, { path, content });
  await writeFile(join(cwd, path), content);
  replayToolResult(prompt, "team_write", id, "Write complete");
}

function replayReadError(prompt, id, path = "private-input.txt") {
  replayToolStart(prompt, "read", id, { path });
  prompt.event({ type: "tool_execution_end", toolName: "read", toolCallId: id, isError: true, result: { content: [{ type: "text", text: "private error body" }] } });
}

async function replayFinish(prompts, index, extra = {}) {
  await replayUntil(() => prompts[index], `prompt ${index} did not dispatch`);
  prompts[index].finish({ status: "done", report: "Assignment complete", ...extra });
}

test("Teams watchdog pauses when a worker never acknowledges cancellation", async (t) => {
  const { team, clock, prompts, aborts, blockers } = await makeWatchdogReplay(t);
  team.start("Pause safely when the Backend worker cannot be stopped");
  await replayFinish(prompts, 0);
  await replayFinish(prompts, 1, { acceptanceChecks: checks });
  await replayUntil(() => prompts[2], "Backend did not dispatch");
  const backend = prompts[2];
  assert.equal(backend.role, "backend");
  assert.equal(backend.writable, true);

  clock.advance(9);
  assert.equal(aborts.length, 0);
  clock.advance(1);
  assert.equal(aborts.length, 1);
  assert.equal(aborts[0].prompt, backend);
  assert.equal(aborts[0].at, 10 * minute);

  // Leave both the prompt and abort pending throughout the grace window.
  const hostState = () => ({ dashboardStatus: team.dashboardStatus, blockerRoles: blockers.map(({ role }) => role) });
  clock.advance(59 / 60);
  await turn();
  assert.deepEqual(hostState(), { dashboardStatus: "working", blockerRoles: [] });
  clock.advance(1 / 60);
  await turn();
  assert.deepEqual(hostState(), { dashboardStatus: "blocked", blockerRoles: ["backend"] });
});

async function replayBackend({ team, prompts }, beforeDesignFinishes) {
  team.start("Implement the agreed change with a watchdog");
  if (beforeDesignFinishes) {
    await replayUntil(() => prompts[0], "Design did not dispatch");
    await beforeDesignFinishes(prompts[0]);
  }
  await replayFinish(prompts, 0);
  await replayFinish(prompts, 1, { acceptanceChecks: checks });
  await replayUntil(() => prompts[2], "Backend did not dispatch");
  assert.equal(prompts[2].role, "backend");
  assert.equal(prompts[2].writable, true);
  return prompts[2];
}

test("Teams watchdog grace blocker identifies the worker and retains its workspace", async (t) => {
  for (const progress of ["backend-edit", "none", "architect-read"]) {
    const replay = await makeWatchdogReplay(t, { settleOnDispose: false });
    const { cwd, team, clock, prompts, aborts, blockers } = replay;
    const withEdit = progress === "backend-edit";
    const priorProgress = progress === "architect-read" ? "new workspace lines read" : undefined;
    if (priorProgress) await writeFile(join(cwd, "design.txt"), "Earlier Architect design evidence\n");
    const backend = await replayBackend(replay, priorProgress ? async (architect) => {
      assert.equal(architect.role, "architect");
      await replayRead(replay, architect, "design.txt", "earlier-architect-read");
      assert.equal(team.snapshot().repair.lastMeaningful, priorProgress);
    } : undefined);
    const workspace = structuredClone(team.snapshot().workspace);
    const path = "retained.txt";
    const edited = "completed Backend edit\n";
    if (withEdit) await replayWrite(replay, backend, path, "persistent-edit", edited);
    // Display a nonempty repair ledger carrying earlier Architect progress.
    const dispatched = priorProgress ? 1 : 0;
    if (priorProgress) {
      backend.finish({ status: "retry", report: "Try a different approach." });
      await replayUntil(() => prompts[3]?.role === "backend", "automatic Backend retry did not dispatch");
    }
    assert.equal(team.snapshot().repair.dispatched, dispatched);
    const listener = await startChatServer({ chat: { team }, closeTeamOnClose: false });
    t.after(listener.close);
    const url = new URL(listener.url);
    const dom = new JSDOM(await readFile(new URL("../web/index.html", import.meta.url), "utf8"));
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const $ = (id) => document.getElementById(id);
    const actions = [];
    const ui = mountAgentTeam(dom.window, { onViewChange() {}, async api(path, body) {
      if (body) actions.push(body);
      const response = await fetch(url.origin + path, {
        headers: { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" },
        ...(body && { method: "POST", body: JSON.stringify(body) }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      return data;
    } });
    clock.advance(10);
    await ui.refresh(true);
    assert.equal(document.querySelector('.team-card[data-role="backend"]').dataset.state, "working");
    assert.equal($("team-attention-dot").hidden, true);
    clock.advance(1);
    await turn();
    const meaningful = withEdit ? "workspace content edited" : undefined;
    assert.equal(aborts.length, 1);
    assert.equal(aborts[0].prompt, prompts[2 + dispatched]);
    assert.equal(team.dashboardStatus, "blocked");
    assert.equal(blockers.length, 1);
    const [blocker] = blockers;
    assert.equal(blocker.role, "backend");
    assert.equal(blocker.stage, "backend");
    assert.equal(blocker.cancellationUnacknowledged, true);
    assert.match(blocker.report, /Backend implementer did not acknowledge cancellation/);
    assert.ok(blocker.report.includes(`Last meaningful result: ${meaningful ?? "none"}.`));
    assert.equal(blocker.repair.lastMeaningful, meaningful ?? priorProgress);
    assert.equal(team.snapshot().repair.lastMeaningful, meaningful ?? priorProgress);
    assert.equal(blocker.repair.dispatched, dispatched);
    assert.equal(team.snapshot().repair.dispatched, dispatched);
    assert.deepEqual(blocker.workspace, workspace);
    assert.deepEqual(team.snapshot().workspace, workspace);
    if (withEdit) assert.equal(await readFile(join(cwd, path), "utf8"), edited);
    await ui.refresh(); // Exercise the revised snapshot through normal API polling.
    assert.match($("agents-team-chip").textContent, /Blocked · cancellation not acknowledged/);
    assert.equal($("team-attention-dot").hidden, false);
    assert.match($("team-status").textContent, /worker may still be running.*retained workspace cannot be resumed.*fresh workspace/);
    if (priorProgress) assert.match($("team-status").textContent, /1\/16 dispatched/);
    assert.doesNotMatch($("team-status").textContent, /Last meaningful result:/, "the round ledger must not be mistaken for the interrupted attempt's progress");
    $("team-view-toggle").click();
    assert.equal($("team-panel").hidden, false);
    document.querySelector('.team-card[data-role="backend"]').click();
    await ui.refresh(true);
    assert.ok($("team-blocker-note").textContent.includes(blocker.report));
    assert.equal($("team-paths").textContent, cwd);
    for (const id of ["team-open-approval", "team-open-result", "team-apply-result"]) assert.equal($(id).hidden, true);
    assert.deepEqual(actions, [], "observing the blocker does not act on it");
    const discard = $("team-stop");
    assert.equal(discard.hidden, false);
    assert.equal(discard.disabled, false);
    discard.click();
    await until(() => discard.hidden, "discard did not reach the host and return a stopped snapshot");
    assert.deepEqual(actions, [{ action: "stop", taskId: blocker.taskId }]);
    assert.equal(team.snapshot().disposition, "discarded");
    assert.deepEqual(team.snapshot().workspace, workspace);
    assert.equal($("team-attention-dot").hidden, true);
    assert.match($("team-status").textContent, /Discarded\. The workspace was retained\./);
    if (withEdit) assert.equal(await readFile(join(cwd, path), "utf8"), edited);
    assert.equal(team.snapshot().repair.dispatched, dispatched);
    assert.equal(prompts.length, 3 + dispatched);
  }
});

test("Teams watchdog grace pause rejects unsafe same-workspace resume paths", async (t) => {
  const cannotResume = /did not acknowledge cancellation.*cannot be resumed/;
  const direction = "Clarify the requirements and continue only within the original brief.";
  const writable = await makeWatchdogReplay(t);
  await replayBackend(writable);
  writable.clock.advance(11);
  const [backendPause] = writable.blockers;
  assert.equal(backendPause.role, "backend");
  const beforeDirection = writable.team.snapshot();
  assert.throws(() => writable.team.resume(backendPause.role, backendPause.pause, direction), cannotResume);
  assert.throws(() => writable.team.resume(backendPause.role, backendPause.pause, direction, undefined, undefined, { decision: "scope-choice" }), cannotResume);
  assert.deepEqual(writable.team.snapshot(), beforeDirection);
  assert.equal(writable.prompts.length, 3);
  assert.equal(writable.blockers.length, 1);

  let selectedWorkspace;
  const prepareInputs = [];
  const replay = await makeWatchdogReplay(t, {
    settleOnDispose: false,
    prepare: async ({ workspace }) => { prepareInputs.push(workspace); return { cwd: selectedWorkspace, head: "base" }; },
  });
  const { cwd, team, clock, prompts, aborts, blockers } = replay;
  selectedWorkspace = cwd;
  await replayBackend(replay);
  await replayFinish(prompts, 2);
  await replayFinish(prompts, 3);
  await replayUntil(() => prompts[4], "Architect review did not dispatch");
  assert.equal(prompts[4].role, "architect");
  clock.advance(11);
  await turn();
  assert.equal(aborts[0].prompt, prompts[4]);
  assert.equal(blockers.length, 1);
  const [pause] = blockers;
  const before = team.snapshot();
  assert.equal(pause.stage, "review");
  assert.equal(pause.reviewCandidateId, undefined, "an unfinished review cannot authorize a candidate-bound return");
  assert.throws(() => team.resume(pause.role, pause.pause, direction), cannotResume);
  assert.throws(() => team.resume(pause.role, pause.pause, direction, undefined, undefined, { decision: "scope-choice" }), cannotResume);
  for (const target of ["backend", "frontend"]) {
    assert.throws(() => team.resume(pause.role, pause.pause, direction, target), cannotResume);
  }
  const binding = { taskId: pause.taskId, round: pause.round, stage: "verify", pause: pause.pause, candidateId: "watchdog-candidate" };
  await assert.rejects(team.requestFreshVerification(binding, () => true, () => true), /requires the current/);
  await assert.rejects(team.reissueVerification(binding, () => true), /stale or not awaiting/);
  assert.throws(() => team.start("Start a different task"), /already started/);
  assert.throws(() => team.start("Follow-up on the same task", undefined, true), /Wait for the team/);
  assert.deepEqual(team.snapshot(), before, "rejected actions must leave the original pause and repair ledger current");
  assert.equal(blockers.length, 1);
  assert.equal(prompts.length, 5);

  team.discardUnfinished(pause.taskId, () => true);
  team.start("Start a different task");
  await replayUntil(() => team.snapshot().phase !== "starting", "new task did not reject the reused workspace");
  assert.equal(team.snapshot().phase, "stopped");
  assert.match(team.snapshot().issue, /needs a fresh workspace/);
  assert.equal(prompts.length, 5);
  assert.deepEqual(prepareInputs, [undefined, undefined]);
  const fresh = await realpath(await mkdtemp(join(tmpdir(), "pi-team-watchdog-fresh-")));
  t.after(() => rm(fresh, { recursive: true, force: true }));
  selectedWorkspace = fresh;
  team.start("Start an independent task");
  await replayUntil(() => prompts[5], "fresh workspace did not dispatch");
  assert.equal(team.snapshot().workspace.cwd, fresh);
  assert.notEqual(team.snapshot().taskId, pause.taskId);
  assert.deepEqual(prepareInputs, [undefined, undefined, undefined]);
});

test("Teams watchdog fences late worker events and settlement after grace expiry", async (t) => {
  for (const promptFirst of [true, false]) {
    const replay = await makeWatchdogReplay(t);
    const { cwd, team, clock, prompts, aborts, blockers } = replay;
    const backend = await replayBackend(replay);
    await writeFile(join(cwd, "late.txt"), "private late result\n");
    replayToolStart(backend, "read", "pending-read", { path: "late.txt" });
    clock.advance(11);
    assert.equal(team.dashboardStatus, "blocked");
    assert.equal(blockers.length, 1);
    const before = structuredClone(team.snapshot("backend"));
    backend.event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: '{"status":"done","report":"Late completion"}' }] } });
    replayToolResult(backend, "read", "pending-read", "private late result\n");
    await replayRead(replay, backend, "late.txt", "late-read");
    const assertFenced = () => {
      assert.deepEqual(team.snapshot("backend"), before, "late work must not change transcript, progress, or pause");
      assert.equal(team.dashboardStatus, "blocked");
      assert.equal(team.snapshot().verification, undefined);
      assert.equal(team.snapshot().applyToken, undefined);
      assert.equal(prompts.length, 3);
      assert.equal(blockers.length, 1);
    };
    const settlements = promptFirst ? [backend.resolve, aborts[0].resolve] : [aborts[0].resolve, backend.resolve];
    for (const settle of settlements) {
      settle();
      await turn();
      assertFenced();
    }
    clock.advance(20);
    assertFenced();
  }
});

test("Teams watchdog recovery waits for prompt settlement and confirmed idle", async (t) => {
  for (const order of ["prompt-first", "abort-first", "abort-fails", "idle-unconfirmed"]) {
    const replay = await makeWatchdogReplay(t, { separateIdle: true });
    const { team, clock, prompts, aborts, idleWaits, blockers } = replay;
    const backend = await replayBackend(replay);
    clock.advance(10);
    assert.equal(aborts.length, 1);
    const assertWaiting = () => {
      assert.equal(team.dashboardStatus, "working");
      assert.equal(team.snapshot().repair.dispatched, 0);
      assert.equal(prompts.length, 3);
      assert.equal(blockers.length, 0);
    };
    assertWaiting();
    if (order === "prompt-first") {
      backend.resolve();
      await turn();
      assertWaiting();
      aborts[0].resolve();
    } else if (order === "abort-first") {
      aborts[0].resolve();
      await turn();
      assertWaiting();
      backend.resolve();
    } else {
      aborts[0].reject(new Error("Abort failed"));
      await replayUntil(() => idleWaits[0], "abort failure did not request independent idle confirmation");
      assert.equal(idleWaits[0].prompt, backend);
      backend.resolve();
      await turn();
      assertWaiting();
      if (order === "idle-unconfirmed") {
        idleWaits[0].reject(new Error("Idle could not be confirmed"));
        await turn();
        assertWaiting();
        clock.advance(1);
        assert.equal(team.dashboardStatus, "blocked");
        assert.equal(blockers.length, 1);
        assert.equal(team.snapshot().repair.dispatched, 0);
        assert.equal(prompts.length, 3);
        continue;
      }
      idleWaits[0].resolve();
    }
    await replayUntil(() => prompts[3], "confirmed idle did not allow recovery");
    assert.equal(prompts[3].role, "backend");
    assert.equal(team.snapshot().repair.dispatched, 1);
    clock.advance(2);
    assert.equal(team.dashboardStatus, "working");
    assert.equal(team.snapshot().repair.dispatched, 1);
    assert.equal(prompts.length, 4);
    assert.equal(aborts.length, 1);
    assert.equal(blockers.length, 0);
  }
});

test("Teams watchdog grace expiry and confirmed idle produce only one outcome", async (t) => {
  for (const [seconds, deliverTimerFirst] of [[59, false], [60, false], [61, false], [60, true]]) {
    const replay = await makeWatchdogReplay(t);
    const { team, clock, prompts, aborts, blockers } = replay;
    const backend = await replayBackend(replay);
    clock.advance(10);
    const grace = clock.pending().find(({ at }) => at === 11 * minute);
    assert.ok(grace, "cancellation did not schedule the grace deadline");
    assert.equal(team.snapshot().repair.dispatched, 0);
    if (deliverTimerFirst) clock.advance(seconds / 60);
    else {
      clock.elapseWithoutCallbacks(seconds / 60);
      assert.equal(team.dashboardStatus, "working", "the scheduled expiry has not been delivered");
      assert.equal(blockers.length, 0);
    }
    backend.resolve();
    aborts[0].resolve();
    const idleWins = seconds < 60;
    if (idleWins) await replayUntil(() => prompts[3], "pre-deadline confirmation did not recover");
    else await turn();
    const hostState = () => ({ status: team.dashboardStatus, prompts: prompts.length, blockers: blockers.length, dispatched: team.snapshot().repair.dispatched });
    const expected = idleWins ? { status: "working", prompts: 4, blockers: 0, dispatched: 1 }
      : { status: "blocked", prompts: 3, blockers: 1, dispatched: 0 };
    assert.deepEqual(hostState(), expected, `settlement at ${seconds}s, timer delivered first: ${deliverTimerFirst}`);
    clock.advance(Math.max(0, (60 - seconds) / 60));
    grace.callback(); // Simulate an obsolete deadline callback delivered after the decision.
    await turn();
    assert.deepEqual(hostState(), expected, "the obsolete callback must not change the outcome");
  }
});

test("Teams watchdog expires on duplicate and no-op activity without losing edits", async (t) => {
  const replay = await makeWatchdogReplay(t);
  const { cwd, team, clock, prompts, aborts, blockers } = replay;
  await writeFile(join(cwd, "notes.txt"), "private line one\nprivate line two\n");
  await writeFile(join(cwd, "reverted.txt"), "original\n");
  team.start("Preserve valid workspace changes when a worker stalls");
  await replayFinish(prompts, 0);
  await replayFinish(prompts, 1, { acceptanceChecks: checks });
  await replayUntil(() => prompts[2], "Backend did not dispatch");
  const backend = prompts[2];
  clock.advance(1);
  await replayRead(replay, backend, "notes.txt", "first-read");
  clock.advance(1);
  await replayWrite(replay, backend, "reverted.txt", "temporary", "first edit\n");
  clock.advance(1);
  await replayWrite(replay, backend, "retained.txt", "persist", "keep this change\n");
  clock.advance(5);
  await replayRead(replay, backend, "notes.txt", "overlap", 2);
  replayToolStart(backend, "read", "format", { path: "notes.txt" });
  replayToolResult(backend, "read", "format", "private line one  \nprivate line two \n\n");
  replayToolResult(backend, "read", "format", "not a fresh result");
  replayToolResult(backend, "read", "unmatched", "not matched to a start");
  replayToolStart(backend, "grep", "overlap-search", { pattern: "line", path: "." });
  replayToolResult(backend, "grep", "overlap-search", "notes.txt:2: private line two");
  await replayWrite(replay, backend, "retained.txt", "no-op", "keep this change\n");
  await replayWrite(replay, backend, "reverted.txt", "revert", "original\n");
  replayReadError(backend, "failed-read");
  backend.event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "I am making excellent progress." }] } });
  replayToolStart(backend, "team_write", "pending", { path: "secret-location.txt", content: "sensitive payload" });
  clock.advance(4);
  assert.equal(aborts.length, 0);
  clock.advance(1);
  assert.equal(aborts.length, 1);
  assert.equal(aborts[0].at, 13 * minute);
  assert.equal(aborts[0].prompt, backend);
  assert.equal(await readFile(join(cwd, "retained.txt"), "utf8"), "keep this change\n");
  assert.equal(await readFile(join(cwd, "reverted.txt"), "utf8"), "original\n");
  backend.resolve();
  aborts[0].resolve();
  await replayUntil(() => prompts[3], "watchdog did not dispatch recovery");
  assert.match(prompts[3].text, /Last meaningful result: workspace content edited\. Pending operation: team_write/);
  replayReadError(prompts[3], "first");
  replayReadError(prompts[3], "second");
  assert.equal(aborts.length, 2, "ordinary identical errors still stop a turn");
  prompts[3].resolve();
  aborts[1].resolve();
  await replayUntil(() => blockers[0], "ordinary repeated error did not pause");
  assert.equal(prompts.length, 4, "ordinary repeated errors do not authorize recovery");
  assert.match(blockers[0].report, /read failed twice/);
  assert.equal(blockers[0].repair.dispatched, 1);
  assert.equal(blockers[0].repair.lastMeaningful, "workspace content edited");
  assert.equal(blockers[0].repair.pending, "team_write");
  assert.doesNotMatch(JSON.stringify(blockers[0]), /sensitive payload|private (?:error body|line)|secret-location/);
});

test("Teams watchdog ignores stale timers and interrupted worker completion", async (t) => {
  const replay = await makeWatchdogReplay(t);
  const { cwd, team, clock, prompts, aborts, blockers } = replay;
  await writeFile(join(cwd, "first.txt"), "new evidence from the initial attempt\n");
  await writeFile(join(cwd, "stale.txt"), "do not publish this stale evidence\n");
  team.start("Keep stale worker events isolated");
  await replayUntil(() => prompts[0], "design not dispatched");
  const first = prompts[0], queued = clock.pending()[0].callback;
  clock.advance(4);
  await replayRead(replay, first, "first.txt", "initial");
  clock.advance(6);
  queued();
  assert.equal(aborts.length, 0, "a queued obsolete timer cannot abort");
  clock.advance(4);
  assert.equal(aborts.length, 1);
  const expired = clock.now();
  first.finish({ status: "done", report: "invalid late completion" });
  await replayRead(replay, first, "stale.txt", "before-idle");
  assert.equal(prompts.length, 1, "prompt completion alone is not idle after interrupt");
  assert.equal(blockers.length, 0);
  aborts[0].resolve();
  await replayUntil(() => prompts[1], "design recovery not dispatched");
  const replacement = prompts[1];
  assert.equal(replacement.role, "architect");
  clock.advance(9);
  queued();
  await replayRead(replay, first, "stale.txt", "while-replaced");
  replayReadError(first, "old-error-one");
  replayReadError(first, "old-error-two");
  first.finish({ status: "done", report: "another invalid late completion" });
  assert.equal(prompts.length, 2);
  clock.advance(1);
  assert.equal(aborts.length, 2, "old evidence cannot renew the replacement");
  assert.equal(aborts[1].at, expired + 10 * minute);
  aborts[1].resolve();
  await turn();
  assert.equal(prompts.length, 2, "abort completion alone cannot replace a pending prompt");
  replacement.finish({ status: "done", report: "discard this late completion too" });
  await replayUntil(() => prompts[2], "second design recovery not dispatched");
  assert.equal(prompts[2].role, "architect");
  for (let i = 2; i <= 6; i++) await replayFinish(prompts, i, i === 3 ? { acceptanceChecks: checks } : {});
  await replayUntil(() => blockers[0], "verification did not open");
  const oldBinding = blockers[0].verification.binding;
  await team.submitEvidence(oldBinding, passing, () => true);
  team.start("Re-review after the new user request", undefined, true);
  await replayUntil(() => prompts[7], "new round not dispatched");
  await replayRead(replay, first, "stale.txt", "next-round");
  first.finish({ status: "blocked", report: "old round must not pause this team" });
  assert.equal(team.snapshot().repair.lastMeaningful, undefined);
  assert.equal(team.snapshot().roles.find(({ id }) => id === "architect").status, "working");
  assert.equal(blockers.length, 1);
  assert.equal(prompts.length, 8);
  assert.doesNotMatch(JSON.stringify(team.snapshot("architect").messages), /invalid late completion|discard this late completion/);
  await assert.rejects(() => team.submitEvidence(oldBinding, passing, () => true), /stale/);
});

test("Teams stops after two no-progress attempts and progress never refunds dispatches", async (t) => {
  const replay = await makeWatchdogReplay(t);
  const { cwd, team, clock, prompts, aborts, blockers } = replay;
  await writeFile(join(cwd, "design.txt"), "The design uses a shared queue.\n");
  team.start("Assign routine recovery with a progress limit");
  await replayFinish(prompts, 0);
  await replayUntil(() => prompts[1], "initial checks assignment missing");
  for (let i = 0; i < 2; i++) {
    clock.advance(10);
    assert.equal(aborts.length, i + 1);
    prompts[i + 1].resolve();
    aborts[i].resolve();
    await replayUntil(() => prompts[i + 2], "automatic watchdog recovery missing");
    assert.equal(team.snapshot().repair.dispatched, i + 1);
    assert.equal(team.snapshot().repair.noProgress, i, "the initial attempt adds no strike");
  }
  await replayRead(replay, prompts[3], "design.txt", "the-first-new-lines");
  assert.equal(team.snapshot().repair.noProgress, 0);
  assert.equal(team.snapshot().repair.dispatched, 2);
  prompts[3].finish("not a report");
  await replayUntil(() => prompts[4], "malformed report recovery missing");
  await replayRead(replay, prompts[4], "design.txt", "changed-id-not-new-lines");
  prompts[4].finish({ status: "retry", report: "Another formulation of the same problem" });
  await replayUntil(() => prompts[5], "a single strike should allow one more automatic dispatch");
  const { selection: unusedSelection, ...requiredCheck } = checks[0];
  prompts[5].finish({ status: "blocked", report: "Unresolved design constraint", acceptanceChecks: [
    { ...requiredCheck, disposition: "unsupported", reason: "No available runner for the agreed check." },
  ] });
  await replayUntil(() => blockers[0], "no-progress limit did not pause");
  const blocked = blockers[0];
  assert.equal(blocked.repair.dispatched, 4);
  assert.equal(blocked.repair.noProgress, 2);
  assert.equal(blocked.repair.stop, "no-progress");
  assert.match(blocked.report, /4\/16 dispatched; no-progress streak 2.*new workspace lines read.*Unresolved design constraint/);

  const dom = new JSDOM(await readFile(new URL("../web/index.html", import.meta.url), "utf8"));
  t.after(() => dom.window.close());
  const $ = id => dom.window.document.getElementById(id);
  const ui = mountAgentTeam(dom.window, { onViewChange() {}, async api(path, body) {
    assert.equal(body, undefined, "observing the host stop must not submit a Teams action");
    const role = new URL(path, "http://localhost").searchParams.get("role") ?? undefined;
    return team.snapshot(role);
  } });
  await ui.refresh(true);
  $("team-view-toggle").click();
  dom.window.document.querySelector('.team-card[data-role="testLead"]').click();
  await ui.refresh(true);
  assert.match($("team-status").textContent, /Automatic dispatches stopped: two consecutive attempts without meaningful progress.*4\/16 dispatched; no-progress streak 2.*new workspace lines read/);
  assert.match($("team-blocker-note").textContent, /Unresolved design constraint.*\s+See Main chat for the next step/);
  assert.equal($("team-direction"), null);
  assert.equal($("team-apply-result").hidden, true);
  assert.throws(() => team.resume(blocked.role, blocked.pause, "Try another approach"), /Automatic repair stopped/);
  assert.throws(() => team.resume(blocked.role, blocked.pause, "Try the same check again", undefined, undefined, { decision: "scope-choice" }), /Automatic repair stopped/);
  assert.equal(prompts.length, 6);
  team.resume(blocked.role, blocked.pause, "Use the revised acceptance criterion.", undefined, { userApproved: true, criterionIds: [requiredCheck.id] });
  await replayUntil(() => prompts[6], "the explicit coverage decision did not dispatch");
  await ui.refresh(true);
  assert.equal(dom.window.document.querySelector('.team-card[data-role="testLead"]').dataset.state, "working");
  assert.match($("team-status").textContent, /Automatic dispatches stopped:.*4\/16 dispatched; no-progress streak 2/,
    "an explicit decision can resume work without lifting the host's automatic stop");
  await replayFinish(prompts, 6, { acceptanceChecks: checks });
  await replayUntil(() => prompts[7], "Backend did not start after the actual coverage decision");
  assert.equal(team.snapshot().repair.dispatched, 4);
  assert.equal(team.snapshot().repair.noProgress, 2, "an actual decision by itself does not reset accounting");
  for (let i = 7; i <= 9; i++) await replayFinish(prompts, i);
  await replayUntil(() => blockers[1], "bound verification did not open");
  await ui.refresh(true);
  assert.equal($("team-attention-dot").hidden, false);
  assert.equal($("team-task-checks-status").textContent, "Awaiting Main verification");
  assert.equal($("team-apply-result").hidden, true);
  await team.submitEvidence(blockers[1].verification.binding, passing, () => true);
  team.start("Account independently for genuine follow-up", undefined, true);
  await replayUntil(() => prompts[10], "follow-up round did not dispatch");
  assert.equal(team.snapshot().round, 2);
  assert.equal(team.snapshot().repair.dispatched, 0);
  assert.equal(team.snapshot().repair.noProgress, 0);
  assert.equal(team.snapshot().repair.lastMeaningful, undefined);
  await ui.refresh(true);
  assert.equal($("team-status").textContent, "", "a genuine follow-up clears the displayed round diagnostics");
  await replayRead(replay, prompts[10], "design.txt", "fresh-in-the-new-round");
  assert.equal(team.snapshot().repair.lastMeaningful, "new workspace lines read");
});

test("Architect opens the default Teams workflow without a shaping stage", async (t) => {
  const blockers = [], handoffs = [];
  const { team, calls } = mockTeam({ resolveRoleSettings: (role) => ({ model: { id: role } }),
    captureBlocker: () => (item) => !!blockers.push(item), captureHandoff: () => (item) => !!handoffs.push(item) });
  t.after(team.close);
  const brief = "Add **compact mode**.\n\n<img src=x onerror=alert(1)>";
  const feedback = "Use the compact label";
  const stages = [
    ["architect", false, /Define the smallest viable design/],
    ["testLead", false, /Before edits, establish concrete observable acceptance checks/],
    ["backend", true, /Implement the backend share/],
    ["frontend", true, /Read the backend changes/],
    ["architect", false, /Architecturally review the combined changes/],
  ];
  let index = 0;
  for (const round of [1, 2]) {
    if (round === 1) team.start(brief);
    else team.start(feedback, undefined, true);
    for (const [role, writable, assignment] of stages) {
      await until(() => calls[index], `${role} did not dispatch in round ${round}`);
      const call = calls[index++];
      assert.equal(call.model.id, role);
      assert.equal(call.writable, writable);
      assert.match(call.text, assignment);
      assert.ok(call.text.includes(`User's task:\n${brief}`));
      if (round === 2) assert.ok(call.text.includes(`User feedback for round 2:\n${feedback}`));
      if (round === 1 && index === 1) {
        assert.deepEqual(team.snapshot().taskBrief, { markdown: brief, html: renderMarkdown(brief).html });
        assert.match(team.snapshot().taskBrief.html, /<strong>compact mode<\/strong>/);
        assert.doesNotMatch(team.snapshot().taskBrief.html, /<img/);
        call.finish("blocked", "Should compact mode be the default or an explicit choice?");
        await until(() => blockers.length === 1, "design decision did not reach Main");
        assert.equal(calls.length, index, "no later role starts while design is paused");
        const { role, stage, pause } = blockers[0];
        assert.deepEqual([role, stage], ["architect", "design"]);
        team.resume(role, pause, "Compact mode is an explicit choice.", undefined, undefined, { decision: "scope-choice" });
        await until(() => calls[index], "Architect did not resume after Main relayed the choice");
        const resumed = calls[index++];
        assert.equal(resumed.worker, call.worker);
        assert.match(resumed.text, /Main chat direction: Compact mode is an explicit choice/);
        resumed.finish("done", "Design ready");
      } else call.finish("done", "Stage complete");
    }
    await until(() => team.snapshot().verification?.status === "awaiting", "Test Lead did not request required evidence");
    assert.equal(calls.length, index, "verification uses Main's observed evidence rather than a new worker turn");
    assert.deepEqual([blockers.at(-1).role, blockers.at(-1).stage], ["testLead", "verify"]);
    assert.deepEqual(blockers.at(-1).acceptanceChecks, checks);
    assert.equal(team.snapshot().result, undefined);
    assert.equal(team.snapshot().applyToken, undefined);
    await verifyFixture(team);
    assert.equal(team.snapshot().phase, "done");
    assert.equal(team.snapshot().taskBrief.markdown, brief);
    assert.equal(handoffs.at(-1).brief, brief);
    assert.deepEqual(Object.keys(handoffs.at(-1).reports), ["design", "checks", "backend", "frontend", "review", "verify"]);
  }
});

test("invalid plans block before edits; failed and not-run evidence require fresh review in the same round", async (t) => {
  let candidate = "integrated-a";
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-team-bind-repair-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const blockers = [], handoffs = [];
  const { team, calls } = mockTeam({ prepare: async () => ({ cwd, head: "base" }), identifyCandidate: async () => candidate,
    captureBlocker: () => (item) => !!blockers.push(item), captureHandoff: () => (item) => !!handoffs.push(item) });
  t.after(team.close);
  const finish = async (index, report, acceptanceChecks) => {
    await until(() => calls.length > index, `stage ${index} did not start`);
    calls[index].finish("done", report, acceptanceChecks);
  };
  team.start("Exercise the helper acceptance checks");
  await finish(0, "Designed");
  await finish(1, "Ideas, not checks", []);
  await until(() => calls[2], "invalid plan did not retry");
  calls[2].finish("blocked", "Duplicate IDs; which criterion is required?", [...checks, ...checks]);
  await until(() => blockers.length === 1);
  assert.equal(blockers[0].stage, "checks");
  assert.ok(calls.every(({ writable }) => !writable));
  team.resume("testLead", blockers[0].pause, "Use the observable success criterion.", undefined, undefined, { decision: "scope-choice" });
  await finish(3, "Concrete checks");
  await finish(4, "Backend edited");
  await finish(5, "Frontend integrated");
  await finish(6, "Architectural review complete");
  assert.ok(calls.slice(4, 6).every(({ text }) => text.includes(JSON.stringify(checks))));
  await until(() => blockers.length === 2);
  const nextBinding = () => team.snapshot().verification.binding;
  const first = nextBinding();
  const submit = (binding, observations, current = () => true) => team.submitEvidence(binding, observations, current);
  assert.deepEqual(blockers[1].acceptanceChecks, checks);
  assert.deepEqual(blockers[1].verification.binding, first);
  for (const broken of [{ taskId: "other" }, { round: 2 }, { pause: first.pause + 1 }, { stage: "review" }, { stage: "scope" }, { candidateId: "other" }]) {
    await assert.rejects(submit({ ...first, ...broken }, passing), /stale/);
  }
  await assert.rejects(submit(first, passing, () => false), /stale/);
  await assert.rejects(submit(first, []), /every required check ID/);
  await assert.rejects(submit(first, [{ id: "result", status: "pass", details: " " }]), /nonempty observed details/);
  assert.throws(() => team.resume("testLead", first.pause, "Looks good"), /Direction alone/);
  assert.equal(team.snapshot().result, undefined);
  assert.equal(team.snapshot().applyToken, undefined);
  await team.submitEvidence(first, [{ id: "result", status: "not run", details: "No trusted runner available" }], () => true, { trustUnavailable: true });
  assert.equal(team.snapshot().verification.status, "not-run");
  assert.equal(team.snapshot().result, undefined);
  assert.equal(team.snapshot().applyToken, undefined);
  await assert.rejects(submit(first, passing), /already supplied/);
  await assert.rejects(team.finish("apply", paths.cwd, () => true), /Wait for the verified/);
  team.resume("testLead", first.pause, "Request fresh Teams verification", undefined, undefined, { decision: "trust-restored", executionAvailable: () => true });
  await finish(7, "Architectural review repeated");
  await until(() => team.snapshot().verification?.status === "awaiting");
  const second = nextBinding();
  await submit(second, [{ id: "result", status: "fail", details: "Opened panel but expected status was missing" }]);
  assert.equal(team.snapshot().verification.status, "failed");
  assert.equal(team.snapshot().result, undefined);
  assert.equal(team.snapshot().applyToken, undefined);
  assert.equal(handoffs.length, 0);
  await team.resume("testLead", second.pause, "Fix the UI status without changing API.", "frontend");
  await until(() => calls[8], "Frontend repair did not dispatch");
  await replayWrite({ cwd }, calls[8], "panel.js", "repair-panel", "export const status = 'ready';\n");
  candidate = "integrated-b";
  await finish(8, "Frontend fixed");
  assert.match(calls[8].text, /Frontend implementer/);
  await finish(9, "Architect reviewed the repair");
  await until(() => team.snapshot().verification?.status === "awaiting");
  const third = nextBinding();
  assert.equal(third.round, first.round);
  assert.notEqual(third.candidateId, second.candidateId);
  assert.deepEqual(team.snapshot().acceptanceChecks, checks);
  await assert.rejects(submit(second, passing), /already supplied/);
  await submit(third, passing);
  assert.equal(team.snapshot().verification.status, "verified");
  assert.equal(handoffs.length, 1);
  assert.deepEqual(handoffs[0].verification.results, passing);
  assert.ok(team.snapshot().applyToken);
});

test("approval polling revisions do not invalidate the verified result Apply token", async (t) => {
  const { team, calls } = mockTeam();
  t.after(team.close);
  team.start("Keep Apply authorization independent from browser receipts");
  await until(() => calls.length === 1);
  calls[0].finish("done", "Design ready");
  await until(() => calls.length === 2);
  calls[1].finish("done", "Checks planned", checks);
  await until(() => calls.length === 3);
  calls[2].finish("done", "Backend complete");
  await until(() => calls.length === 4);
  calls[3].finish("done", "Frontend complete");
  await until(() => calls.length === 5);
  calls[4].finish("done", "Review complete");
  await until(() => team.snapshot().verification?.status === "awaiting");
  const binding = team.snapshot().verification.binding;
  const gate = createTeamBrowserApproval({
    onChange: () => team.touch(),
    validate: async request => team.validateVerificationCandidate(request.verification, () => true),
    execute: async request => team.submitEvidence(request.binding.verification, passing, () => true),
  });
  const id = gate.stage({ verification: binding, sessionId: "test-session", branch: 1, taskGeneration: team.snapshot().taskGeneration }, {}, []);
  const before = team.snapshot().revision;
  gate.decide(id, "approve");
  await until(() => gate.snapshot().state === "completed" && typeof team.snapshot().applyToken === "string");
  const after = team.snapshot();
  assert.ok(after.revision > before, "approval/verification transitions are visible to Teams polling");
  assert.equal(team.validateApplyToken(after.applyToken), true);
  assert.equal(after.verification.status, "verified");
  assert.equal(calls.length, 5, "verification completes without starting another worker or applying changes");
  team.close();
});

test("Test Lead can correct an invalid disposition without dropping acceptance checks", async (t) => {
  const { team, calls } = mockTeam();
  t.after(team.close);
  const plan = Array.from({ length: 11 }, (_, index) => ({
    ...checks[0], id: `check-${index + 1}`,
    selection: { ...checks[0].selection, name: `observes result ${index + 1}` },
  }));
  team.start("Plan every required check");
  await until(() => calls.length === 1);
  calls[0].finish("done", "Design ready");
  await until(() => calls.length === 2);
  assert.match(calls[1].text, /"status":"done".*"acceptanceChecks":.*"disposition":"required".*"selection":/);

  const malformed = plan.map((row, index) => index === 5 ? { ...row, disposition: "executable" } : row);
  calls[1].finish("done", "All required checks planned", malformed);
  await until(() => calls.length === 3);
  assert.match(calls[2].text, /Previous result: Acceptance check row 6: use "disposition":"required"/);
  assert.equal(calls.some(({ writable }) => writable), false, "an invalid plan cannot start implementation");
  assert.deepEqual(team.snapshot().acceptanceChecks, [], "a malformed plan is not frozen as accepted coverage");

  calls[2].finish("done", "Same checks with a corrected disposition", plan);
  await until(() => calls.length === 4);
  assert.equal(calls[3].writable, true);
  assert.deepEqual(team.snapshot().acceptanceChecks, plan);
});

test("blocked Test Lead reports retain valid checklist rows in the blocker and snapshot", async (t) => {
  const blockers = [];
  const { team, calls } = mockTeam({ captureBlocker: () => (item) => !!blockers.push(item) });
  t.after(team.close);
  const rows = [{ id: "suite", observe: "The whole suite runs", expected: "Every test passes", disposition: "unsupported", reason: "No supported full-suite runner." },
    { id: "probe", observe: "The named probe asserts the response", expected: "The response is correct", disposition: "required", selection: { file: "test/probe.test.mjs", name: "probe asserts response" } }];
  team.start("Retain a blocked Test Lead checklist");
  await until(() => calls.length === 1);
  calls[0].finish("done", "Design ready");
  await until(() => calls.length === 2);
  calls[1].finish("blocked", "Need Main decision", rows);
  await until(() => blockers.length === 1);
  assert.equal(blockers[0].stage, "checks");
  assert.deepEqual(blockers[0].acceptanceChecks, rows);
  assert.deepEqual(team.snapshot().acceptanceChecks, rows);
  assert.equal(calls.some(({ writable }) => writable), false);
  assert.equal(team.snapshot().roles.find(({ id }) => id === "testLead").status, "paused");
});

test("unsupported planning blocker retains every required criterion until directly equivalent evidence is planned", async (t) => {
  const blockers = [];
  const { team, calls } = mockTeam({ captureBlocker: () => (item) => !!blockers.push(item) });
  t.after(team.close);
  const required = [{ id: "suite", observe: "The entire suite completes", expected: "All top-level tests pass", disposition: "unsupported", reason: "No safe full-suite registered runner or exact dedicated test." },
    { id: "probe", observe: "The API probe asserts its result", expected: "The result is correct", disposition: "required", selection: { file: "test/probe.test.mjs", name: "API probe asserts the result" } }];
  const resolved = [{ id: "suite", observe: required[0].observe, expected: required[0].expected, disposition: "required", selection: { file: "test/suite-evidence.test.mjs", name: "All top-level suite evidence is exercised" } }, required[1]];
  team.start("Plan all blocking criteria");
  await until(() => calls.length === 1);
  calls[0].finish("done", "Design ready");
  await until(() => calls.length === 2);
  calls[1].finish("done", "Cannot execute the entire suite", required);
  await until(() => blockers.length === 1);
  assert.equal(blockers[0].stage, "checks");
  assert.deepEqual(blockers[0].acceptanceChecks, required);
  assert.equal(calls.some(({ writable }) => writable), false, "no implementer is assigned before evidence is feasible");
  assert.match(blockers[0].report, /suite.*directly equivalent supported evidence.*explicit requirement\/coverage trade-off/s);
  assert.deepEqual(team.snapshot().acceptanceChecks, required);

  team.resume("testLead", blockers[0].pause, "Keep every criterion and plan equivalent evidence for the suite row.");
  await until(() => calls.length ===  3);
  const narrowed = [required[1]];
  calls[2].finish("done", "Suite no longer needed", narrowed);
  await until(() => calls.length === 4);
  assert.match(calls[3].text, /Preserve every criterion ID and its exact observe\/expected assertion/);
  assert.deepEqual(team.snapshot().acceptanceChecks, required, "a replacement plan cannot overwrite the blocked frozen rows");
  calls[3].finish("done", "Equivalent named suite test", resolved);
  await until(() => calls.length === 5);
  assert.equal(calls[4].writable, true, "only a complete supported replacement unlocks Backend");
  assert.deepEqual(team.snapshot().acceptanceChecks, resolved);
});

test("dashboard status stays absent when initial workspace preparation fails", async () => {
  const { team } = mockTeam({ prepare: async () => { throw new Error("workspace unavailable"); } });
  team.start("Cannot prepare");
  assert.equal(team.dashboardStatus, "working", "starting is in progress until preparation settles");
  await until(() => team.snapshot().phase === "idle", "failed preparation did not settle");
  assert.equal(team.dashboardStatus, undefined);
  team.close();
});

test("hands off one shared workspace, pauses on a decision, and resumes before the next implementer", async () => {
  const { team, calls, disposed } = mockTeam();
  team.start("Split the UI and server responsibility.");
  assert.equal(team.dashboardStatus, "working");
  await turn();
  assert.equal(calls[0].writable, false);
  assert.equal(calls.length, 1);
  calls[0].finish("done", "Backend owns API; frontend owns the panel.");
  await turn();
  assert.match(calls[1].text, /Backend owns API/);
  calls[1].finish("done", "Acceptance checks ready.");
  await until(() => calls[2], "Backend did not start after planning");
  assert.deepEqual(calls.map(({ cwd, writable }) => [cwd, writable]), [[paths.cwd, false], [paths.cwd, false], [paths.cwd, true]]);
  assert.match(calls[2].text, /Backend owns API/);
  calls[2].finish("retry", "First approach failed");
  await turn();
  calls[3].finish("blocked", "No change after reading the loader; need to choose the route.");
  await turn();
  const backend = team.snapshot("backend").roles.find(({ id }) => id === "backend");
  assert.equal(backend.status, "paused");
  assert.equal(team.dashboardStatus, "blocked");
  assert.match(backend.report, /No change.*choose the route/);
  assert.equal(calls.length, 4, "frontend must not start while the backend is paused");
  assert.throws(() => team.resume("backend", backend.pause + 1, "Use the old route"), /not waiting/);
  team.resume("backend", backend.pause, "Use the old route");
  assert.equal(team.dashboardStatus, "working", "resuming a paused role clears Blocked");
  assert.throws(() => team.resume("backend", backend.pause, "Duplicate direction"), /not waiting/);
  await turn();
  assert.match(calls[4].text, /User direction: Use the old route/);
  calls[4].finish("done", "API is ready");
  await turn();
  assert.match(calls[5].text, /backend: API is ready/);
  assert.match(calls[5].text, /Current workspace changes \(Git status\):\n M api\.js/);
  calls[5].finish("done", "Panel is ready");
  await turn();
  assert.match(calls[6].text, /frontend: Panel is ready/);
  assert.equal(team.snapshot().result, undefined, "the combined result is not ready without review");
  calls[6].finish("done", "Tests still need to run");
  await verifyFixture(team);
  assert.equal(team.snapshot().phase, "done");
  assert.equal(team.dashboardStatus, "review-ready");
  assert.deepEqual(team.snapshot().result, exampleChanges);
  assert.equal(disposed.length, 0, "keep role sessions available for feedback");
  team.close();
  assert.equal(disposed.length, 4);
});

test("two identical tool errors pause without making another model turn", async () => {
  const { team, calls } = mockTeam();
  team.start("Inspect storage");
  await turn();
  for (const id of ["one", "two"]) {
    calls[0].event({ type: "tool_execution_start", toolCallId: id, toolName: "read", args: { path: "missing.md" } });
    calls[0].event({ type: "tool_execution_end", toolCallId: id, toolName: "read", isError: true, result: { content: [{ type: "text", text: "Missing file" }] } });
  }
  await turn();
  assert.equal(calls.length, 1);
  assert.match(team.snapshot().roles.find(({ id }) => id === "architect").report, /read failed twice/);
  assert.match(team.snapshot("architect").messages.find(({ who }) => who === "Tool error").text, /Missing file/);
  team.close();
});

const stalePath = "web/chat/team.css";
const staleDetail = `Could not find edits[0] in ${stalePath}. The oldText must match exactly including all whitespace and newlines.`;
function staleEdit(call, id) {
  call.event({ type: "tool_execution_start", toolCallId: id, toolName: "team_edit", args: { path: stalePath, edits: [{ oldText: "old", newText: "new" }] } });
  call.event({ type: "tool_execution_end", toolCallId: id, toolName: "team_edit", isError: true, result: { content: [{ type: "text", text: staleDetail }] } });
}
async function reachBackend(team, calls) {
  team.start("Improve the shared composer");
  await turn();
  calls[0].finish("done", "Scope set");
  await turn();
  calls[1].finish("done", "Checks set");
  await until(() => calls[2], "Backend did not start after planning");
}

test("stale edits get one re-read retry and one Main chat assist on the same worker, then pause", async (t) => {
  const assisted = [];
  const { team, calls } = mockTeam({ assistStaleEdit: async (blocker) => {
    assisted.push(blocker);
    return "Main chat checked the current target; re-read it and retry the smallest exact edit.";
  } });
  t.after(team.close);
  await reachBackend(team, calls);
  const worker = calls[2].worker;
  staleEdit(calls[2], "first");
  calls[2].finish("blocked", staleDetail);
  await turn();
  assert.match(calls[3].text, /Re-read the current file at "web\/chat\/team\.css".*smallest unique oldText/);
  assert.equal(calls[3].worker, worker);
  assert.deepEqual(assisted, []);
  assert.equal(team.snapshot().roles.find(({ id }) => id === "backend").status, "working");
  staleEdit(calls[3], "second");
  staleEdit(calls[3], "third");
  await turn();
  assert.deepEqual(assisted, [{ role: "Backend implementer", path: stalePath, detail: staleDetail, edit: { oldText: "old", newText: "new" }, workspace: paths }]);
  assert.match(calls[4].text, /Main chat checked the current target/);
  assert.equal(calls[4].worker, worker);
  assert.ok(team.snapshot("backend").messages.some(({ who }) => who === "Main chat"));
  staleEdit(calls[4], "last");
  calls[4].finish("retry", "Still stale");
  await turn();
  const role = team.snapshot().roles.find(({ id }) => id === "backend");
  assert.equal(role.status, "paused");
  assert.match(role.report, /Could not recover the exact-match edit/);
  assert.equal(calls.length, 5);
});

test("a real product decision still pauses even after a stale edit was reported", async (t) => {
  let assisted = false;
  const { team, calls } = mockTeam({ assistStaleEdit: async () => { assisted = true; return "Unexpected assist"; } });
  t.after(team.close);
  await reachBackend(team, calls);
  staleEdit(calls[2], "before-decision");
  calls[2].finish("blocked", "Should this change apply to all chats or Teams only?");
  await turn();
  const role = team.snapshot().roles.find(({ id }) => id === "backend");
  assert.equal(role.status, "paused");
  assert.match(role.report, /all chats or Teams only/);
  assert.equal(assisted, false);
  assert.equal(calls.length, 3);
});

test("the shared worktree starts from committed HEAD, exposes the combined diff, and limits writes", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "team-test-repo-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init");
  await writeFile(join(repo, "app.txt"), "base");
  git("add", "app.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "feat: add fixture");
  const workspace = await prepareTeamWorkspace(repo);
  t.after(() => rm(dirname(workspace.cwd), { recursive: true, force: true }));
  await writeFile(join(repo, "app.txt"), "unstaged user changes");
  await assert.rejects(prepareTeamWorkspace(repo), /clean checkout/);
  const root = await realpath(workspace.cwd);
  const other = await realpath(repo);
  assert.equal(await readFile(join(root, "app.txt"), "utf8"), "base");
  await writeFile(await teamWritePath(root, "app.txt"), "backend edits");
  await writeFile(await teamWritePath(root, "ui.txt"), "frontend uses backend edits");
  const pathspecName = ":(glob)*.txt";
  await writeFile(await teamWritePath(root, pathspecName), "pathspec-like filename");
  const result = await inspectTeamWorkspace(workspace, true);
  assert.match(result.files, / M app\.txt/);
  assert.match(result.files, /\?\? ui\.txt/);
  assert.match(result.diff, /\+backend edits/);
  assert.match(result.diff, /\+frontend uses backend edits/);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.patchCheck, { status: "passed" });
  const pathspecFile = result.changedFiles.find(({ path }) => path === pathspecName);
  assert.ok(pathspecFile && pathspecFile.start !== null && pathspecFile.end !== null);
  assert.match(result.diff.slice(pathspecFile.start, pathspecFile.end), /\+pathspec-like filename/);
  await writeFile(join(root, "ui.txt"), "trailing whitespace \n");
  const bad = await inspectTeamWorkspace(workspace, true);
  assert.equal(bad.patchCheck.status, "issues");
  assert.match(bad.patchCheck.details, /ui\.txt:1: trailing whitespace/);
  const assist = (edit) => assistTeamStaleEdit({ workspace, path: "ui.txt", edit });
  assert.match(await assist(), /Main chat confirmed.*Re-read the current file/);
  assert.match(await assist({ oldText: "  trailing whitespace\n", newText: "clean text" }), /matches line 1 after trimming whitespace/);
  assert.match(await assist({ oldText: "A different line", newText: "trailing whitespace" }), /replacement text occurs once and the old text is absent/);
  assert.equal(await readFile(join(root, "ui.txt"), "utf8"), "trailing whitespace \n", "automatic help is read-only");
  assert.equal(await readFile(join(repo, "app.txt"), "utf8"), "unstaged user changes");
  await symlink(other, join(root, "escape"), "dir");
  await symlink(join(other, "new.txt"), join(root, "dangling"));
  for (const path of ["../frontend/app.txt", ".git", "escape/new.txt", "dangling"]) {
    await assert.rejects(teamWritePath(root, path), /worktree|symlink/);
    await assert.rejects(assistTeamStaleEdit({ workspace, path }), /worktree|symlink/);
  }
});

test("team retains the requirement, caps feedback at three reviews, and stops on discard", async (t) => {
  const { team, calls, disposed } = mockTeam();
  t.after(team.close);
  for (let index = 0; index < 3; index++) {
    team.start(index ? `Feedback ${index}` : "Original requirement", undefined, index > 0);
    assert.equal(team.dashboardStatus, "working", "initial work and feedback both publish as working");
    for (let stage = 0; stage < 5; stage++) {
      await until(() => calls[index * 5 + stage], `round ${index + 1} stage ${stage} did not start`);
      calls[index * 5 + stage].finish("done", "Reviewed work");
    }
    await verifyFixture(team);
    assert.equal(team.snapshot().phase, "done");
    assert.equal(team.snapshot().round, index + 1);
    assert.equal(team.snapshot().brief, "Original requirement");
    assert.equal(team.snapshot().feedback, index ? `Feedback ${index}` : "");
  }
  assert.throws(() => team.start("Fourth round", undefined, true), /3-round limit/);
  assert.equal(team.dashboardStatus, "review-ready");
  await team.finish("discard", paths.cwd, () => true);
  assert.equal(team.dashboardStatus, undefined);
  assert.equal(team.snapshot().phase, "stopped");
  assert.equal(team.snapshot().disposition, "discarded");
  assert.deepEqual(team.snapshot().result, exampleChanges);
  assert.equal(disposed.length, 4);
});

test("a disposed task remains inspectable until a fresh task starts, then the next task has clean round-one state", async (t) => {
  const { team, calls } = mockTeam();
  t.after(team.close);
  team.start("Task A");
  const taskA = team.snapshot().taskId;
  for (let stage = 0; stage < 5; stage++) {
    await until(() => calls[stage], `stage ${stage} did not start`);
    calls[stage].finish("done", "Task A stage complete");
  }
  await verifyFixture(team);
  assert.equal(team.snapshot().phase, "done");
  await team.finish("discard", paths.cwd, () => true);
  const retained = team.snapshot();
  assert.equal(retained.disposition, "discarded");
  assert.equal(retained.result, exampleChanges);
  assert.equal(retained.canStart, true);
  team.start("Task B");
  assert.equal(team.snapshot().taskId, taskA, "A remains inspectable while B is preparing");
  assert.equal(team.snapshot().result, exampleChanges);
  await turn();
  const next = team.snapshot();
  assert.notEqual(next.taskId, taskA);
  assert.equal(next.round, 1);
  assert.equal(next.disposition, undefined);
  assert.equal(next.result, undefined);
  assert.equal(team.snapshot().brief, "Task B");
  for (const { id, pause } of next.roles) {
    assert.equal(pause, 0);
    const messages = team.snapshot(id).messages;
    if (id === "architect") {
      assert.deepEqual(messages.map(({ who }) => who), ["Assignment"]);
      assert.match(messages[0].text, /Task B/);
      assert.doesNotMatch(messages[0].text, /Task A/);
    } else assert.deepEqual(messages, []);
  }
  assert.notEqual(calls[5].worker, calls[0].worker, "task B opens a fresh worker conversation");
});

test("a deferred final inspection from discarded task A cannot publish an outcome or apply token onto task B", async (t) => {
  let resolveInspection;
  let inspectionStarted = false;
  let workspaceNumber = 0;
  const { team, calls } = mockTeam({
    prepare: async () => ({ cwd: `/tmp/task-${++workspaceNumber}`, head: `head-${workspaceNumber}` }),
    inspectWorkspace: async (_workspace, includeDiff = false) => {
      if (!includeDiff) return { files: "", diff: "", truncated: false };
      if (!inspectionStarted) {
        inspectionStarted = true;
        return new Promise((resolve) => { resolveInspection = resolve; });
      }
      return exampleChanges;
    },
  });
  t.after(team.close);
  team.start("Task A");
  const taskA = team.snapshot().taskId;
  for (let stage = 0; stage < 5; stage++) {
    await until(() => calls.length > stage, `task A stage ${stage} did not start`);
    calls[stage].finish("done", "A stage complete");
  }
  await until(() => inspectionStarted, "task A's final inspection did not start");
  team.discardUnfinished(taskA, () => true);
  assert.equal(team.snapshot().disposition, "discarded");
  team.start("Task B");
  await until(() => calls.length > 5, "task B did not start");
  const taskB = team.snapshot().taskId;
  assert.notEqual(taskB, taskA);
  assert.equal(team.snapshot().round, 1);
  resolveInspection(exampleChanges);
  await turn();
  const current = team.snapshot();
  assert.equal(current.taskId, taskB);
  assert.equal(current.phase, "active");
  assert.equal(current.result, undefined);
  assert.equal(current.applyToken, undefined);
});

test("apply checks the reviewed Git patch and leaves the result unstaged", async (t) => {
  const repo = await mkdtemp(join(tmpdir(), "team-apply-test-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" }).toString();
  git("init");
  await writeFile(join(repo, "app.txt"), "base\n");
  git("add", "app.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "feat: add fixture");
  const workspace = await prepareTeamWorkspace(repo);
  t.after(() => rm(dirname(workspace.cwd), { recursive: true, force: true }));
  let nextWorkspace = workspace;
  const { team, calls } = mockTeam({ prepare: async ({ workspace: currentWorkspace }) => {
    if (currentWorkspace) return currentWorkspace;
    if (nextWorkspace) { const prepared = nextWorkspace; nextWorkspace = undefined; return prepared; }
    return prepareTeamWorkspace(repo);
  }, inspectWorkspace: inspectTeamWorkspace, identifyCandidate: identifyTeamCandidate });
  t.after(team.close);
  const largeEdit = "team edit\n" + "a bounded line in the integrated patch\n".repeat(2600);
  team.start("Edit the fixture");
  for (let stage = 0; stage < 5; stage++) {
    await until(() => calls.length > stage, "worker did not start");
    if (stage === 2) await writeFile(join(workspace.cwd, "app.txt"), largeEdit);
    if (stage === 3) await writeFile(join(workspace.cwd, "new.txt"), "new file\n");
    calls[stage].finish("done", "Reviewed work");
  }
  await until(() => team.snapshot().verification?.status === "awaiting");
  const pending = team.snapshot().verification.binding;
  await writeFile(join(workspace.cwd, "new.txt"), "different bytes, same status\n");
  await assert.rejects(team.submitEvidence(pending, passing, () => true), /candidate changed/);
  assert.equal(team.snapshot().result, undefined);
  assert.equal(team.snapshot().verification.status, "changed");
  await writeFile(join(workspace.cwd, "new.txt"), "new file\n");
  team.resume("testLead", team.snapshot().verification.binding.pause, "Repeat architecture review.");
  await until(() => calls.length === 6);
  calls[5].finish("done", "Reviewed restored work");
  await verifyFixture(team);
  const confirmation = team.snapshot();
  assert.equal(typeof confirmation.applyToken, "string");
  assert.ok(confirmation.result.diff.length > 80_000, "a complete review patch over the old preview limit is applicable");
  assert.equal(team.dashboardStatus, "review-ready");
  assert.equal(team.validateApplyToken(confirmation.applyToken), true);
  assert.equal(team.validateApplyToken(`${confirmation.applyToken}stale`), false);
  const originalToken = confirmation.applyToken;
  assert.deepEqual(confirmation.result.changedFiles.map(({ path, start, end }) => [path, start, end]), [
    ["app.txt", confirmation.result.diff.indexOf("diff --git"), confirmation.result.diff.lastIndexOf("diff --git")],
    ["new.txt", confirmation.result.diff.lastIndexOf("diff --git"), confirmation.result.diff.length],
  ]);
  await writeFile(join(workspace.cwd, "app.txt"), "not reviewed\n");
  await assert.rejects(team.finish("apply", repo, () => true), /changed after review/);
  assert.equal(team.dashboardStatus, "blocked", "a changed candidate revokes verification");
  assert.equal(team.validateApplyToken(originalToken), false);
  assert.equal(team.snapshot().result, undefined);
  await writeFile(join(workspace.cwd, "app.txt"), largeEdit);
  team.resume("testLead", team.snapshot().verification.binding.pause, "Repeat architectural review and collect fresh observations.");
  await until(() => calls.length === 7, "re-review did not start");
  calls[6].finish("done", "Review repeated");
  await verifyFixture(team);
  await writeFile(join(repo, "app.txt"), "user edit\n");
  const dirtyCheckoutToken = team.snapshot().applyToken;
  await assert.rejects(team.finish("apply", repo, () => true), /clean checkout/);
  assert.equal(team.validateApplyToken(dirtyCheckoutToken), false, "dirty-checkout rejection invalidates its token");
  assert.equal(typeof team.snapshot().applyToken, "string");
  assert.notEqual(team.snapshot().applyToken, dirtyCheckoutToken);
  assert.equal(await readFile(join(repo, "app.txt"), "utf8"), "user edit\n");
  await writeFile(join(repo, "app.txt"), "base\n");
  await assert.rejects(team.finish("apply", repo, () => false), /Wait for the verified/);
  await team.finish("apply", repo, () => true);
  assert.equal(team.snapshot().disposition, "applied");
  assert.equal(team.dashboardStatus, undefined, "successful apply clears the summary");
  assert.equal(git("rev-parse", "HEAD").trim(), workspace.head);
  assert.match(git("status", "--porcelain"), / M app\.txt\n\?\? new\.txt/);
  assert.equal(await readFile(join(repo, "new.txt"), "utf8"), "new file\n");
  assert.equal(await readFile(join(repo, "app.txt"), "utf8"), largeEdit);
  await assert.rejects(prepareTeamWorkspace(repo), /clean checkout/);
  git("reset", "--hard", workspace.head);
  git("clean", "-fd");
  team.start("Task B after cleaning the applied fixture checkout");
  await until(() => team.snapshot().round === 1 && team.snapshot().taskId !== confirmation.taskId, "task B did not install after applying A and cleaning the fixture");
  const workspaceB = team.snapshot().workspace;
  assert.notEqual(workspaceB.cwd, workspace.cwd, "task B gets a distinct retained worktree");
  assert.equal(workspaceB.head, workspace.head);
  t.after(() => rm(dirname(workspaceB.cwd), { recursive: true, force: true }));
});

test("team API binds explicit apply to a same-origin current-round token and rejects stale confirmations", async (t) => {
  let accepted = 0;
  let branchCurrent = false;
  const team = {
    snapshot: () => ({ round: 2, phase: "done", taskId: "task-one" }),
    validateApplyToken: (token) => token === "current-token",
    finish: async (action, cwd, isCurrent) => { assert.equal(action, "apply"); assert.equal(cwd, "/checkout"); assert.equal(isCurrent(), true); accepted++; },
    close() {},
  };
  const opened = await startChatServer({ chat: { team, getCwd: () => "/checkout", isTeamApplyCurrent: () => branchCurrent } });
  t.after(opened.close);
  const url = new URL(opened.url);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  const send = (body, overrides) => fetch(`${url.origin}/api/team`, { method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(body) });
  const confirmation = { action: "apply", taskId: "task-one", round: 2, applyToken: "current-token" };
  assert.equal((await send(confirmation, { Authorization: "" })).status, 401);
  assert.equal((await send(confirmation, { Origin: "http://another.invalid" })).status, 403);
  assert.equal((await send({ action: "apply", round: 1, applyToken: "current-token" })).status, 400);
  assert.equal((await send({ action: "apply", round: 2, applyToken: "stale-token" })).status, 400);
  assert.equal(accepted, 0);
  assert.equal((await send(confirmation)).status, 400, "reopened/old-branch listener cannot apply");
  assert.equal(accepted, 0);
  branchCurrent = true;
  assert.equal((await send(confirmation)).status, 200);
  assert.equal(accepted, 1);
});

test("apply listener currency predicate rejects a post-confirmation stale transition once before writing", async (t) => {
  const checkout = await mkdtemp(join(tmpdir(), "team-stale-listener-"));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  const target = join(checkout, "reviewed.txt");
  await writeFile(target, "unchanged checkout\\n");
  let listenerCurrent = true;
  let writes = 0;
  const team = {
    snapshot: () => ({ round: 1, phase: "done", taskId: "task-one" }),
    validateApplyToken: (token) => token === "valid-token",
    finish: async (_action, _cwd, isCurrent) => {
      listenerCurrent = false; // Simulate a branch/listener transition after confirmation but before the write.
      if (!isCurrent()) throw new Error("The Main chat or team changed. No changes were applied.");
      writes++;
      await writeFile(target, "unexpected write\\n");
    },
    close() {},
  };
  const opened = await startChatServer({ chat: { team, getCwd: () => checkout, isTeamApplyCurrent: () => listenerCurrent }, isCurrent: () => listenerCurrent });
  t.after(opened.close);
  const url = new URL(opened.url);
  const response = await fetch(`${url.origin}/api/team`, {
    method: "POST",
    headers: { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "apply", taskId: "task-one", round: 1, applyToken: "valid-token" }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /changed/);
  assert.equal(writes, 0);
  assert.equal(await readFile(target, "utf8"), "unchanged checkout\\n");
});

test("team API requires the live chat token and same-origin POSTs; close disposes workers without handing off", async (t) => {
  let delivered = false;
  const { team, calls, disposed } = mockTeam({ captureHandoff: () => () => (delivered = true) });
  const opened = await startChatServer({ chat: { getBranch: () => [], isIdle: () => true, team } });
  t.after(opened.close);
  const url = new URL(opened.url);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  const api = (path, options) => fetch(url.origin + path, options);
  const settings = { action: "settings", role: "architect", settings: { model: "openai/gpt-6-luna", effort: "medium" } };
  const post = (body, credentials = headers) => api("/api/team", { method: "POST", headers: credentials, body: JSON.stringify(body) });
  assert.equal((await api("/api/team")).status, 401);
  assert.equal((await post(settings, { ...headers, Origin: "http://another.invalid" })).status, 403);
  assert.equal((await (await api("/api/response", { headers })).json()).team, true);
  const initial = await (await api("/api/team", { headers })).json();
  assert.equal(initial.settings.architect.model, "openai/gpt-6.2-sol");
  assert.equal(initial.settings.backend.effort, "high");
  assert.ok(Array.isArray(initial.modelChoices));
  const update = await post(settings);
  assert.equal(update.status, 200);
  assert.equal((await update.json()).settings.architect.model, "openai/gpt-6-luna");
  assert.equal((await post({ action: "start", attemptGeneration: initial.taskGeneration, brief: "Old form" })).status, 400);
  assert.equal(team.snapshot().phase, "idle");
  team.start("Test");
  await until(() => calls.length === 1, "team controller did not start");
  assert.equal((await post(settings)).status, 400);
  opened.close();
  assert.equal(disposed.length, 1);
  assert.equal(team.snapshot().phase, "stopped");
  await turn();
  assert.equal(delivered, false);
});

test("browser Stop cannot discard after a Main-chat branch switch and only discards unfinished work", async (t) => {
  let branchCurrent = true;
  const { team } = mockTeam();
  const opened = await startChatServer({ chat: { team, isTeamActionCurrent: () => branchCurrent } });
  t.after(opened.close);
  const url = new URL(opened.url);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  const post = (body) => fetch(`${url.origin}/api/team`, { method: "POST", headers, body: JSON.stringify(body) });
  team.start("Unfinished task");
  await until(() => team.snapshot().phase === "active", "team did not become active");
  const taskId = team.snapshot().taskId;
  branchCurrent = false;
  const staleStop = await post({ action: "stop", taskId });
  assert.equal(staleStop.status, 400);
  assert.equal(team.snapshot().phase, "active");
  assert.equal(team.snapshot().disposition, undefined, "a stale browser action does not unlock the task");
  branchCurrent = true;
  assert.equal((await post({ action: "stop", taskId })).status, 202);
  assert.equal(team.snapshot().phase, "stopped");
  assert.equal(team.snapshot().disposition, "discarded");
  assert.equal(team.snapshot().canStart, true);
  assert.equal((await post({ action: "stop", taskId })).status, 400, "a reviewed/disposed task is not stopped again");
});

test("closing and reopening the browser view keeps the running team and workspace", async (t) => {
  const { team, calls, disposed } = mockTeam();
  t.after(team.close);
  const chat = { getBranch: () => [], isIdle: () => true, team };
  const open = async () => {
    const listener = await startChatServer({ chat, closeTeamOnClose: false });
    t.after(listener.close);
    const url = new URL(listener.url);
    return (path, body) => fetch(url.origin + path, {
      headers: { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" },
      ...(body && { method: "POST", body: JSON.stringify(body) }),
    });
  };
  const first = await open();
  team.start("One task");
  await until(() => calls.length === 1, "team controller did not start");
  assert.equal((await first("/api/close", {})).status, 200);
  const second = await open();
  const snapshot = await (await second("/api/team?role=architect")).json();
  assert.equal(snapshot.phase, "active");
  assert.equal(snapshot.round, 1);
  assert.deepEqual(snapshot.workspace, paths);
  assert.match(snapshot.messages[0].text, /One task/);
  assert.equal(calls.length, 1);
  assert.equal(disposed.length, 0);
});

const screenshot = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGIGAAAOAAfXb+R4AAAAAElFTkSuQmCC";
async function until(condition, message) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail(message);
}

function assertPreStartRoster(document) {
  const roster = document.getElementById("team-roles");
  const cards = [...roster.querySelectorAll(".team-card:not([hidden])")];
  assert.equal(roster.closest("#team-panel").hidden, false);
  assert.equal(roster.hidden, false);
  assert.deepEqual(cards.map((card) => card.querySelector("strong").textContent), [
    "Main conversation", "Backend implementer", "Frontend implementer", "Software architect", "Test Lead",
  ]);
  for (const card of cards) {
    if (card.dataset.role !== "lead") assert.equal(card.querySelector(".team-card-state").textContent, "Not started");
    assert.equal(card.disabled, true, "there is no role transcript to open yet");
  }
}

test("the served Agents panel preserves Main and shows the verified combined Team result", async (t) => {
  const prepared = [];
  const { team, calls } = mockTeam({ prepare: async (options) => {
    prepared.push(options);
    if (prepared.length === 1) throw new Error("Could not prepare the test worktrees.");
    return options.workspace ?? paths;
  } });
  const branch = [{ id: "main-user", type: "message", message: { role: "user", content: "Private unrelated Main chat text" } }];
  const helperStarts = [];
  const helpers = createHelpers({ cwd: "/tmp", models: () => [{ key: JSON.stringify(["openai", "gpt-6-luna"]), label: "Luna (openai)", efforts: ["high"] }],
    resolveModel: async () => ({ provider: "openai", id: "gpt-6-luna" }), openWorker: async () => { helperStarts.push(true); throw new Error("unexpected worker startup"); } });
  let autoEnabled = false;
  const teamDelegation = { get: () => autoEnabled, set: (enabled) => { autoEnabled = enabled; } };
  const opened = await startChatServer({ chat: { getBranch: () => branch, isIdle: () => true, team, teamDelegation, helpers } });
  t.after(opened.close);
  const url = new URL(opened.url);
  for (const asset of ["/app.js", "/chat/page.js", "/chat/team.js", "/chat/team-pets.js", "/chat/team.css", "/chat/helpers.js", "/chat/helpers.css"]) {
    assert.equal((await fetch(url.origin + asset)).status, 200, `${asset} must be served`);
  }
  const dom = new JSDOM(await (await fetch(opened.url)).text(), { url: opened.url });
  const { window } = dom;
  t.after(() => window.close());
  const oldAttachmentKey = "pi-chat:team-notifications:attachment-v1";
  const oldAttachment = JSON.stringify({ origin: "http://127.0.0.1:49173", attachment: "a".repeat(36), preference: "b".repeat(64), ticket: "old-ticket" });
  window.sessionStorage.setItem(oldAttachmentKey, oldAttachment);
  const desktopCalls = [];
  window.open = (...args) => { desktopCalls.push(["popup", ...args]); return null; };
  window.Notification = class {
    static permission = "granted";
    static async requestPermission() { desktopCalls.push(["permission"]); return "granted"; }
    constructor(title) { desktopCalls.push(["notification", title]); }
  };
  let postRequests = 0;
  window.fetch = (path, opts = {}) => {
    if (opts.method === "POST") postRequests++;
    return fetch(url.origin + path, { ...opts,
      headers: { ...opts.headers, ...(opts.method === "POST" ? { Origin: url.origin } : {}) },
    });
  };
  // jsdom does not implement native dialog methods; retain the browser's open/close state for this UI test.
  window.HTMLDialogElement.prototype.showModal = function() { this.open = true; };
  window.HTMLDialogElement.prototype.close = function() { this.open = false; };
  let poll;
  const originalSetTimeout = window.setTimeout.bind(window);
  const originalClearTimeout = window.clearTimeout.bind(window);
  window.setTimeout = (fn, ms, ...args) => {
    if (fn.name !== "poll") return originalSetTimeout(fn, ms, ...args);
    poll = fn;
    return -1;
  };
  window.clearTimeout = (id) => {
    if (id === -1) poll = undefined;
    else originalClearTimeout(id);
  };
  const runPoll = () => {
    const next = poll;
    assert.ok(next, "expected a scheduled chat poll");
    poll = undefined;
    return next();
  };
  await startChatPage(window, { loadNotes: async () => undefined });
  const $ = (id) => window.document.getElementById(id);
  await until(() => !$("team-monitor").hidden && !$("helpers-monitor").hidden, "Teams and helper controls not ready");
  const helperToggle = $("helpers-enabled");
  assert.equal($("chat-tools").contains($("helpers-monitor")), false);
  assert.equal($("chat-tools").parentElement, window.document.querySelector("main"));
  assert.deepEqual([...$("chat-tools-content").children].map(({ id }) => id), ["chat-note", "annotations-panel"]);
  assert.equal($("agents-content").parentElement, $("team-panel"));
  assert.deepEqual([...$("agents-content").children].map(({ id }) => id), ["team-monitor", "helpers-monitor"]);
  assert.equal((await fetch(url.origin + "/chat/team-form.js", { headers: { Authorization: `Bearer ${url.hash.slice(1)}` } })).status, 404);
  assert.equal($("helpers-cards").contains(helperToggle), false, "permission remains outside the scrollable pet list");
  assert.equal($("helpers-cards").contains($("helpers-stop")), false, "Stop remains outside the scrollable pet list");
  const toggle = $("team-view-toggle");
  const composer = $("chat-input");
  composer.value = "Unsent main draft";
  assert.ok($("chat-form").contains(toggle));
  assert.equal(toggle.previousElementSibling, $("status"));
  const controls = $("conversation-controls");
  const heading = controls.querySelector(".chat-heading");
  assert.ok(heading, "live heading is inside its controls row");
  assert.equal(heading.parentElement, controls);
  assert.equal($("response").parentElement, $("conversation"));
  assert.equal($("session-title-status").textContent, "Ready");
  assert.equal(toggle.getAttribute("aria-label"), "Open Agents");
  for (const id of ["team-setup", "team-start", "team-files", "team-include-product-owner", "team-direction", "team-feedback", "team-new-task"]) assert.equal($(id), null);
  assert.ok(toggle.querySelector("svg.team-mode-icon[aria-hidden=true]"));
  toggle.click();
  assert.equal(toggle.getAttribute("aria-label"), "Hide Agents");
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(heading.parentElement, controls, "Teams keeps the session toolbar inside the conversation controls wrapper");
  assert.equal(controls.parentElement, $("conversation"));
  assert.equal($("chat-tools-content").hidden, false);
  assert.equal($("team-panel").parentElement, window.document.body, "the team sidebar is outside the notes and the conversation");
  assert.equal(composer.readOnly, false);
  assertPreStartRoster(window.document);
  assert.equal($("team-panel").querySelector(".team-notifications, #team-notifications-toggle, #team-notifications-status"), null);
  assert.equal($("team-stop").hidden, true);
  const autoDelegate = $("team-auto-delegate");
  assert.equal(autoDelegate.hidden, false);
  assert.equal(autoDelegate.closest("form"), $("chat-form"));
  assert.equal(helperToggle.checked, true, "helper permission starts on");
  assert.equal(teamDelegation.get(), false, "default helper permission does not enable Team auto-delegation");
  assert.deepEqual(helperStarts, [], "opening the panel does not launch work");
  helperToggle.click();
  await until(() => !helpers.snapshot().enabled && !helperToggle.checked && !helperToggle.disabled);
  autoDelegate.click();
  await until(() => autoDelegate.getAttribute("aria-checked") === "true");
  assert.equal(helpers.snapshot().enabled, false, "enabling Team auto-delegation does not enable helpers");
  helperToggle.click();
  await until(() => helpers.snapshot().enabled && helperToggle.checked);
  assert.deepEqual(helperStarts, [], "enabling helpers does not launch work");
  assert.equal($("agents-disclosure"), null);
  toggle.click();
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal($("team-panel").hidden, true);
  assert.equal(heading.parentElement, controls);
  assert.equal($("chat-input"), composer, "the same Main composer remains mounted");
  assert.equal(composer.value, "Unsent main draft");
  toggle.click();
  assert.equal($("team-panel").hidden, false);

  // Exercise preparation and the reviewed result through the controller. Main's authorization
  // and exact attachment selection are exercised separately through the extension.
  const attachments = [
    { name: "acceptance.md", mimeType: "text/markdown", data: Buffer.from("Use a teal outline.").toString("base64") },
    { name: "reference.png", mimeType: "image/png", data: screenshot },
  ];
  team.start("Build the status screen", attachments);
  await until(() => team.snapshot().issue.includes("Could not prepare"), "preparation did not fail as arranged");
  await runPoll();
  await until(() => $("team-status").textContent.includes("Could not prepare"), "preparation failure not shown in Agents");
  assert.equal(calls.length, 0);
  team.start("Build the status screen", attachments);
  await until(() => calls.length === 1, "Start did not reach the runner");
  await runPoll();
  await until(() => !$("team-stop").hidden, "team activity did not reach the sidebar");
  assert.deepEqual(prepared, Array.from({ length: 2 }, () => ({ hasImages: true, workspace: undefined, settings: teamRoleDefaults })));
  assert.equal($("team-panel").hidden, false);
  assert.deepEqual([...$("team-roles").querySelectorAll(".team-card:not([hidden]):not(:disabled) strong")].map((name) => name.textContent), [
    "Main conversation", "Backend implementer", "Frontend implementer", "Software architect", "Test Lead",
  ]);
  assert.equal(composer.value, "Unsent main draft");
  assert.equal(composer.readOnly, false);
  const stop = $("team-stop");
  const mainCard = window.document.querySelector('.team-card[data-role="lead"]');
  assert.equal(mainCard.nextElementSibling, stop, "Discard unfinished team task is a separate button in the Main conversation row");
  assert.equal(stop.hidden, false);
  assert.equal(stop.getAttribute("aria-label"), "Discard unfinished team task");
  assert.equal(stop.title, "Discard unfinished team task and retain its workspace");
  assert.ok(stop.querySelector('svg[aria-hidden="true"]'));
  assert.equal(stop.textContent.trim(), "");
  $("team-context-tab").click();
  assert.equal($("team-roster-view").hidden, true);
  assert.equal($("team-context").hidden, false);
  assert.equal($("team-task-brief").querySelector("p").textContent, "Build the status screen");
  assert.match($("team-context").textContent, /Architect owns design and review/);
  $("team-roster-tab").click();
  assert.equal($("team-roster-view").hidden, false);
  assert.equal($("team-context").hidden, true);
  calls[0].finish("done", "Design ready");
  await turn();
  calls[1].finish("done", "Checks ready");
  await until(() => calls.length === 3, "preflight did not allow Backend to start");
  calls[2].finish("done", "Backend edited");
  await turn();
  assert.equal(calls.length, 4);
  for (const call of calls) {
    assert.doesNotMatch(call.text, /Private unrelated Main chat text|Unsent main draft/);
    assert.match(call.text, /Build the status screen/);
    assert.match(call.text, /Attached file: "acceptance\.md" ---\nUse a teal outline\./);
    assert.deepEqual(call.options.images, [{ type: "image", mimeType: "image/png", data: screenshot }]);
  }
  // Role transcripts stay small and don't retransmit attachment bytes.
  assert.doesNotMatch(JSON.stringify(team.snapshot("architect").messages), /Use a teal outline|iVBORw0KGgo/);
  calls[3].finish("done", "Frontend wired");
  await turn();
  calls[4].finish("done", "Reviewed both changes");
  await until(() => team.snapshot().verification?.status === "awaiting");
  await runPoll();
  await until(() => $("team-task-checks-status").textContent === "Awaiting Main verification", "verification pause did not render");
  assert.equal($("team-open-result").hidden, true);
  assert.equal($("team-apply-result").hidden, true);
  await verifyFixture(team);
  await runPoll();
  await until(() => !$("team-open-result").hidden, "Combined result did not become available");
  assert.equal(stop.hidden, true, "discard unfinished control is hidden when review is complete");
  assert.equal($("team-result").hidden, true, "completion must not interrupt Main chat");
  assert.equal(composer.readOnly, false);
  for (const [id, icon, label] of [["team-open-result", "⁉️", "View team result"], ["team-apply-result", "✅", "Apply team result"]]) {
    assert.equal($(id).textContent, `${icon} ${label}`);
    assert.equal($(id).getAttribute("aria-label"), label);
    assert.equal($(id).firstElementChild.getAttribute("aria-hidden"), "true");
  }
  $("team-open-result").click();
  assert.equal($("team-result").hidden, false);
  assert.equal(heading.parentElement, controls);
  assert.match($("team-result-workspace").textContent, /shared-team/);
  const copied = [];
  const clipboard = { writeText: async (text) => { copied.push(text); } };
  Object.defineProperty(window.navigator, "clipboard", { value: clipboard });
  assert.equal($("team-copy-workspace").getAttribute("aria-label"), "Copy workspace path");
  $("team-copy-workspace").click();
  await until(() => $("team-workspace-copy-status").textContent === "Workspace path copied.");
  assert.deepEqual(copied, [$("team-result-workspace").textContent]);
  clipboard.writeText = async () => { throw new Error("Not permitted"); };
  $("team-copy-workspace").click();
  await until(() => $("team-workspace-copy-status").textContent.includes("copy manually"));
  assert.equal($("team-result-title").textContent, "Build the status screen");
  assert.equal($("team-result-brief").querySelector("p").textContent, "Build the status screen");
  assert.match($("team-round").textContent, /Verified.*Round 1 of 3/);
  assert.equal($("team-result-checks-status").textContent, "Verified by Main");
  assert.match($("team-result-checks-list").textContent, /Expected:.*Observed \(Pass\):/s);
  assert.match($("team-result-files").textContent, /api\.js[\s\S]+ui\.js/);
  assert.equal($("team-result-file-count").textContent, "3 files");
  const resultFiles = [...$("team-result-files").querySelectorAll('[role="option"]')];
  assert.equal(resultFiles.length, 3);
  assert.equal(resultFiles[0].getAttribute("aria-selected"), "true", "select the first changed file by default");
  assert.match($("team-result-diff").textContent, /<img src=x>/);
  assert.match($("team-result-diff").textContent, /@@ -1,2 \+1,3 @@/);
  assert.equal($("team-result-diff").querySelector("img"), null);
  const displayedDiffRows = [...$("team-result-diff").querySelectorAll(".team-diff-line")];
  assert.equal(displayedDiffRows.length, 4);
  assert.deepEqual([...displayedDiffRows[0].children].map((node) => node.textContent), ["1", "", "−", "-- old content"]);
  assert.equal(displayedDiffRows[0].classList.contains("team-diff-remove"), true);
  assert.deepEqual([...displayedDiffRows[1].children].map((node) => node.textContent), ["", "1", "+", "++ new content"]);
  assert.equal(displayedDiffRows[1].classList.contains("team-diff-add"), true);
  assert.deepEqual([...displayedDiffRows[2].children].map((node) => node.textContent), ["2", "2", "", "context survives"]);
  assert.deepEqual([...displayedDiffRows[3].children].map((node) => node.textContent), ["", "3", "+", "<img src=x>"]);
  resultFiles[1].click();
  assert.equal($("team-result-files").querySelector('[aria-selected="true"]').textContent, "A ui.js");
  assert.equal($("team-result-files").querySelector('[aria-selected="true"]').getAttribute("aria-label"), "Added: ui.js");
  assert.match($("team-result-diff").textContent, /UI file content/);
  assert.doesNotMatch($("team-result-diff").textContent, /<img src=x>/, "file switching never shows another file's patch");
  $("team-result-files").querySelectorAll('[role="option"]')[2].click();
  assert.equal($("team-result-files").querySelector('[aria-selected="true"]').textContent, "A empty.txt");
  assert.match($("team-result-diff").textContent, /No text diff is available.*metadata-only change/);
  assert.equal($("team-result-diff").querySelectorAll(".team-diff-line, .team-diff-hunk").length, 0, "file metadata is not shown as numbered diff content");
  $("team-result-files").querySelector('[role="option"]').click();
  const currentFirstFile = $("team-result-files").querySelector('[role="option"]');
  currentFirstFile.focus();
  currentFirstFile.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  assert.equal($("team-result-files").querySelector('[aria-selected="true"]').textContent, "A ui.js", "arrow keys switch files");
  $("team-result-files").querySelector('[role="option"]').click();
  assert.equal($("team-apply-result").hidden, false, "Apply is available for the reviewed result");
  assert.equal($("team-apply-result").previousElementSibling, $("team-open-result"), "Apply sits beside View");
  const postsBeforeCancel = postRequests;
  $("team-apply-result").click();
  assert.equal($("team-apply-dialog").open, true);
  assert.match($("team-apply-description").textContent, /original checkout.*unstaged.*does not commit or push/i);
  $("team-apply-cancel").click();
  assert.equal($("team-apply-dialog").open, false);
  assert.equal(postRequests, postsBeforeCancel, "Cancel sends no apply request");
  $("team-apply-result").click();
  const escapeCancel = new window.Event("cancel", { cancelable: true });
  assert.equal($("team-apply-dialog").dispatchEvent(escapeCancel), true, "Escape cancellation is not prevented");
  if (!escapeCancel.defaultPrevented) $("team-apply-dialog").close();
  assert.equal(postRequests, postsBeforeCancel, "Escape sends no apply request");
  toggle.click();
  assert.equal($("team-result").hidden, true, "main chat view replaces the team result without discarding it");
  toggle.click();
  assert.equal($("team-result").hidden, true, "reopening the sidebar does not leave Main chat");
  $("team-open-result").click();
  assert.match($("team-result-diff").textContent, /<img src=x>/);
  $("team-result-back").click();
  assert.equal($("team-result").hidden, true);
  assert.equal(composer.value, "Unsent main draft");
  team.start("Make the status easier to read", undefined, true);
  await until(() => calls.length === 6, "Feedback did not reach the runner");
  assert.deepEqual(prepared[2], { hasImages: false, workspace: paths, settings: teamRoleDefaults });
  assert.equal(calls[5].worker, calls[0].worker);
  assert.match(calls[5].text, /Build the status screen[\s\S]+User feedback for round 2:\nMake the status easier to read/);
  assert.equal(calls[5].options.images, undefined, "do not resend past round attachments");
  assert.match(JSON.stringify(team.snapshot("architect").messages), /Design ready/, "the role transcript is retained");
  assert.equal(window.sessionStorage.getItem(oldAttachmentKey), oldAttachment, "retired preferences are left untouched");
  assert.deepEqual(desktopCalls, [], "opening Agents and polling Team activity no longer triggers desktop APIs");
});

test("team result distinguishes binary, unavailable, truncated, and empty previews", async (t) => {
  const dom = new JSDOM(await readFile(new URL("../web/index.html", import.meta.url), "utf8"));
  t.after(() => dom.window.close());
  const d = dom.window.document;
  const binaryPatch = `diff --git a/image "quoted".png b/image "quoted".png
GIT binary patch
literal 1
`;
  const snapshot = { phase: "done", revision: 1, round: 1, maxRounds: 3, brief: "Preview files", roles: [],
    workspace: { cwd: "/tmp/team" }, result: { files: "binary and text", diff: binaryPatch, truncated: true, changedFiles: [
      { key: "binary", path: 'image "quoted".png', status: "M", start: 0, end: binaryPatch.length },
      { key: "text", path: "src/not-in-preview.txt", status: "M", start: null, end: null },
    ] } };
  const ui = mountAgentTeam(dom.window, { onViewChange() {}, api: async (_path) => snapshot });
  await ui.refresh();
  d.getElementById("team-view-toggle").click();
  d.getElementById("team-open-result").click();
  assert.equal(d.getElementById("team-result-truncated").hidden, false);
  assert.match(d.getElementById("team-result-files").textContent, /image "quoted"\.png/, "paths render literally");
  assert.match(d.getElementById("team-result-diff").textContent, /No displayable text patch/);
  d.getElementById("team-result-files").querySelectorAll('[role="option"]')[1].click();
  assert.match(d.getElementById("team-result-diff").textContent, /No displayable text patch/, "null range does not borrow another file's diff");
  snapshot.result = { files: "", diff: "", truncated: false, changedFiles: [] };
  snapshot.revision++;
  await ui.refresh(true);
  assert.match(d.getElementById("team-result-diff").textContent, /No changes to display/);
  assert.equal(d.getElementById("team-result-truncated").hidden, true);
});

test("the team result keeps file selection and keyboard focus when a fresh snapshot has the same files", async (t) => {
  const dom = new JSDOM(await readFile(new URL("../web/index.html", import.meta.url), "utf8"));
  t.after(() => dom.window.close());
  const { window } = dom;
  const { document } = window;
  const $ = id => document.getElementById(id);
  const apiPatch = "@@ -1 +1 @@\n-old API\n+new API\n";
  const makeResult = (uiPatch) => ({
    files: "modified API and UI", diff: apiPatch + uiPatch, truncated: false,
    changedFiles: [
      { key: "api", path: "api.js", status: "M", start: 0, end: apiPatch.length },
      { key: "ui", path: "ui.js", status: "M", start: apiPatch.length, end: apiPatch.length + uiPatch.length },
    ],
  });
  const snapshot = { phase: "done", revision: 1, round: 1, maxRounds: 3, brief: "Preview files", roles: [],
    result: makeResult("@@ -1 +1 @@\n-old UI\n+new UI\n") };
  const ui = mountAgentTeam(window, { onViewChange() {}, api: async () => structuredClone(snapshot) });
  await ui.refresh();
  $("team-view-toggle").click();
  $("team-open-result").click();
  const list = $("team-result-files"), diff = $("team-result-diff");
  const press = key => document.activeElement.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  list.firstElementChild.focus();
  assert.equal(press("End"), false);
  const selected = list.lastElementChild;
  assert.equal(document.activeElement, selected);
  assert.equal(selected.getAttribute("aria-selected"), "true");
  assert.match(diff.textContent, /new UI/);
  const lines = diff.firstElementChild;

  snapshot.revision++;
  snapshot.issue = "Unrelated team status update.";
  await ui.refresh(true);
  assert.equal($("team-status").textContent, snapshot.issue, "the Teams sidebar rendered the new snapshot");
  assert.equal(list.lastElementChild, selected);
  assert.equal(document.activeElement, selected);
  assert.equal(diff.firstElementChild, lines);
  assert.equal(press("Home"), false);
  assert.equal(document.activeElement, list.firstElementChild);
  assert.match(diff.textContent, /new API/);
  assert.equal(press("ArrowDown"), false);
  assert.equal(document.activeElement, selected);

  snapshot.revision++;
  snapshot.result = makeResult("@@ -1 +1 @@\n-old UI\n+updated UI patch\n");
  await ui.refresh(true);
  assert.equal(document.activeElement, selected, "a patch-only update does not replace the file button");
  assert.match(diff.textContent, /updated UI patch/);
  assert.doesNotMatch(diff.textContent, /new API/);

  snapshot.revision++;
  snapshot.result.changedFiles.pop();
  await ui.refresh(true);
  assert.equal(document.activeElement, list.firstElementChild, "when the selected file disappears, focus follows the fallback selection");
  assert.equal(list.firstElementChild.getAttribute("aria-selected"), "true");
  assert.match(diff.textContent, /new API/);
});

test("Agents cancels the displayed preparation without taking over Main", async (t) => {
  const dom = new JSDOM(await readFile(new URL("../web/index.html", import.meta.url), "utf8"));
  t.after(() => dom.window.close());
  const { window } = dom;
  const $ = (id) => window.document.getElementById(id);
  const prep = Promise.withResolvers();
  const { team, calls } = mockTeam({ prepare: () => prep.promise });
  t.after(() => { team.close(); prep.resolve(paths); });
  const ui = mountAgentTeam(window, { onViewChange() {}, async api(_path, body) {
    if (body?.action === "cancel-start") team.cancelStart(body.attemptGeneration);
    if (body?.action === "stop") team.discardUnfinished(body.taskId, () => true);
    return team.snapshot();
  } });
  await ui.refresh();
  $("team-view-toggle").click();
  team.start("Build the status screen");
  await ui.refresh(true);
  assert.equal($("team-start"), null);
  assert.equal($("team-cancel-start").hidden, false);
  assertPreStartRoster(window.document);
  $("team-cancel-start").click();
  await turn();
  prep.resolve(paths);
  await turn();
  assert.equal(team.snapshot().phase, "idle", "cancelling initial preparation restores the idle slot");
  assert.equal(team.snapshot().canStart, true);
  assert.equal(calls.length, 0, "cancelled preparation must not start workers");
  assert.match($("team-status").textContent, /preparation was cancelled/i);
});

test("the Main conversation discard control discards unfinished work without navigating Main", async (t) => {
  const dom = new JSDOM(await readFile(new URL("../web/index.html", import.meta.url), "utf8"));
  t.after(() => dom.window.close());
  const { window } = dom;
  const $ = (id) => window.document.getElementById(id);
  const { team, calls } = mockTeam();
  t.after(team.close);
  const actions = [];
  let mainFocus = 0;
  const ui = mountAgentTeam(window, { onViewChange() {}, focusMain() { mainFocus++; }, async api(_path, body) {
    if (body) actions.push(body.action);
    if (body?.action === "stop") team.discardUnfinished(body.taskId, () => true);
    return team.snapshot();
  } });
  team.start("Build the status screen");
  await until(() => calls.length === 1);
  await ui.refresh();
  $("team-view-toggle").click();
  window.document.querySelector('.team-card[data-role="architect"]').click();
  assert.equal($("team-conversation").hidden, false);
  const before = mainFocus;
  $("team-stop").click();
  await until(() => $("team-stop").hidden);
  assert.deepEqual(actions, ["stop"]);
  assert.equal(team.snapshot().phase, "stopped");
  assert.equal(team.snapshot().disposition, "discarded");
  assert.equal(mainFocus, before, "stopping is independent from the Main conversation button");
});

test("invalid team attachments fail before preparation and large text uses a private local path", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "team-input-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { saveChatAttachments } = await import("../src/chat-attachments.ts");
  let prepared = false;
  const { team, calls } = mockTeam({
    prepare: async () => { prepared = true; return paths; },
    saveAttachments: (items) => saveChatAttachments(dir, "test-session", items),
  });
  t.after(team.close);
  assert.throws(() => team.start("Read this", [{ name: "bad.png", mimeType: "image/png", data: "dGV4dA==" }]), /expected a valid PNG/);
  assert.equal(prepared, false);
  assert.equal(team.snapshot().phase, "idle");
  const text = "x".repeat(513 * 1024);
  team.start("", [{ name: "build.log", mimeType: "text/plain", data: Buffer.from(text).toString("base64") }]);
  await until(() => calls.length === 1, "Large attachment did not reach the runner");
  const path = JSON.parse(calls[0].text.match(/Local path: (.+)/)[1]);
  assert.equal(await readFile(path, "utf8"), text);
  assert.ok(calls[0].text.length < 2000, "Large contents should not be sent inline");
});

test("Main chat shows a handoff receipt, not the raw handoff, and still renders legacy team reports", async (t) => {
  const branch = [{ id: "previous", type: "message", message: { role: "assistant", content: "I’m ready." } }];
  const opened = await startChatServer({ chat: { getBranch: () => branch, isIdle: () => true } });
  t.after(opened.close);
  const url = new URL(opened.url);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}` };
  const get = async (suffix = "") => (await fetch(`${url.origin}/api/response${suffix}`, { headers })).json();
  assert.equal((await get()).cursor, "previous");
  branch.push({ id: "report", type: "custom_message", customType: teamReportType, display: true, content: "**Tests still needed.** <img src=x>" });
  branch.push({ id: "hidden", type: "custom_message", customType: "unrelated", display: true, content: "Do not show other custom messages." });
  branch.push({ id: "handoff", type: "custom_message", customType: teamHandoffType, display: false, details: { round: 2 }, content: "Private handoff notes" });
  const { messages, cursor } = await get("?after=previous");
  assert.deepEqual(messages.map(({ role }) => role), ["team-report", "team-handoff"]);
  assert.ok(messages.every(({ canBranch }) => canBranch === undefined));
  assert.doesNotMatch(JSON.stringify(messages), /Private handoff notes/);
  assert.deepEqual((await get(`?after=${cursor}`)).messages, []);

  const dom = new JSDOM(await readFile(new URL("../web/index.html", import.meta.url), "utf8"));
  t.after(() => dom.window.close());
  const transcript = mountTranscript(dom.window, { isViewingLive: () => true, isCommentOpen: () => false, setTooltip: () => {} });
  transcript.appendLive(messages);
  const report = dom.window.document.querySelector("#response .team-report-turn");
  assert.equal(report.querySelector("h2").textContent, "Software architect · Team report");
  assert.equal(report.querySelector("strong").textContent, "Tests still needed.");
  assert.equal(report.querySelector("img, [data-response-id], .reply-branch"), null);
  assert.ok(report.querySelector('[aria-label="Copy response"]'));
  const receipt = dom.window.document.querySelector("#response .team-handoff-turn");
  assert.equal(receipt.querySelector("h2").textContent, "Team handoff");
  assert.match(receipt.textContent, /Round 2 received/);
  assert.equal(receipt.querySelector("[data-response-id], .reply-branch"), null);
});

test("team role controls support keyboard selection and dismissal, update one role, and lock after start", async (t) => {
  const dom = new JSDOM(await readFile(new URL("../web/index.html", import.meta.url), "utf8"));
  t.after(() => dom.window.close());
  const d = dom.window.document;
  const modelChoices = [
    { key: "openai/gpt-6.2-sol", label: "Sol", efforts: ["medium", "high"] },
    { key: "openai/gpt-6-luna", label: "Luna", efforts: ["high"] },
  ];
  const settings = { architect: { model: modelChoices[0].key, effort: "medium" }, backend: { model: modelChoices[1].key, effort: "high" }, frontend: { model: modelChoices[1].key, effort: "high" }, testLead: { model: modelChoices[0].key, effort: "medium" } };
  let phase = "idle";
  const roles = [{ id: "backend", name: "Backend implementer" }, { id: "frontend", name: "Frontend implementer" }, { id: "architect", name: "Software architect" }, { id: "testLead", name: "Test Lead" }];
  const posts = [];
  const current = () => ({ phase, canStart: phase === "idle", revision: 1, modelChoices, settings,
    roles: roles.map((role) => ({ ...role, ...settings[role.id], status: "queued" })) });
  const ui = mountAgentTeam(dom.window, { onViewChange() {}, api: async (_path, body) => {
    if (body?.action === "settings") { posts.push(body); Object.assign(settings[body.role], body.settings); return current(); }
    return current();
  } });
  await ui.refresh();
  d.getElementById("team-view-toggle").click();
  const architectCard = d.querySelector('.team-card[data-role="architect"]').parentElement;
  const testLeadCard = d.querySelector('.team-card[data-role="testLead"]').parentElement;
  assert.equal(architectCard.hidden, false, "the Architect is configurable before a run");
  assert.equal(architectCard.querySelector(".team-card").disabled, true, "the pre-run gear is separate from the role transcript");
  assert.equal(testLeadCard.hidden, false);
  const testLeadGear = testLeadCard.querySelector(".team-agent-gear");
  testLeadGear.click();
  assert.match(testLeadGear.getAttribute("aria-label"), /Configure Test Lead/);
  assert.match(testLeadCard.querySelector(".team-agent-settings-status").textContent, /Sol · medium effort/);
  assert.deepEqual(posts, [], "opening settings does not start or alter a task");
  const architectGear = architectCard.querySelector(".team-agent-gear");
  const architectPopover = architectCard.querySelector(".team-agent-settings");
  const measurePopover = (popover) => Object.defineProperties(popover, {
    offsetWidth: { get: () => Math.min(300, dom.window.innerWidth - 16) },
    offsetHeight: { value: 240 },
  });
  measurePopover(architectPopover);
  dom.window.innerWidth = 800;
  dom.window.innerHeight = 600;
  architectGear.getBoundingClientRect = () => ({ right: 690, top: 70, bottom: 100 });
  architectGear.click();
  assert.equal(architectGear.getAttribute("aria-expanded"), "true");
  assert.equal(architectPopover.style.left, "390px");
  assert.equal(architectPopover.style.top, "106px", "settings open just beneath the gear when they fit");
  const pointerErrors = [];
  dom.window.addEventListener("error", (event) => pointerErrors.push(event.error));
  d.getElementById("chat-input").dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
  assert.deepEqual(pointerErrors, []);
  assert.equal(architectGear.getAttribute("aria-expanded"), "false");
  architectGear.click();
  assert.match(architectCard.querySelector(".team-agent-settings-status").textContent, /Sol · medium effort/);
  const modelInput = architectCard.querySelector('[role="combobox"]');
  const press = (key, target = modelInput) => target.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  assert.equal(d.activeElement, modelInput);
  modelInput.value = "OpEnAi/";
  modelInput.dispatchEvent(new dom.window.Event("input"));
  const choices = [...architectPopover.querySelectorAll('[role="option"]')];
  assert.deepEqual(choices.map((choice) => choice.textContent), ["Sol", "Luna"]);
  assert.equal(press("ArrowDown"), false);
  assert.equal(choices[0].getAttribute("aria-selected"), "true");
  assert.equal(press("ArrowDown"), false);
  assert.equal(choices[0].getAttribute("aria-selected"), "false");
  assert.equal(choices[1].getAttribute("aria-selected"), "true");
  assert.equal(modelInput.getAttribute("aria-activedescendant"), choices[1].id);
  assert.equal(press("Enter"), false);
  await turn();
  assert.deepEqual(posts, [{ action: "settings", role: "architect", settings: { model: modelChoices[1].key, effort: "high" } }]);
  assert.deepEqual(settings.testLead, { model: modelChoices[0].key, effort: "medium" }, "only the selected role is changed");
  const backendCard = d.querySelector('.team-card[data-role="backend"]').parentElement;
  const backendGear = backendCard.querySelector(".team-agent-gear");
  const backendPopover = backendCard.querySelector(".team-agent-settings");
  backendGear.getBoundingClientRect = () => ({ right: 50, top: 520, bottom: 550 });
  measurePopover(backendPopover);
  backendGear.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
  assert.equal(architectGear.getAttribute("aria-expanded"), "true", "pointerdown must not reposition another gear before click");
  backendGear.click();
  assert.equal(architectGear.getAttribute("aria-expanded"), "false");
  assert.equal(backendGear.getAttribute("aria-expanded"), "true");
  assert.equal(d.querySelectorAll(".team-agent-settings:not([hidden])").length, 1);
  assert.equal(backendPopover.style.top, "274px", "the popover flips above a gear near the bottom");
  assert.equal(backendPopover.style.left, "8px", "the popover stays inside the left edge");
  dom.window.innerWidth = 260;
  dom.window.innerHeight = 320;
  backendGear.getBoundingClientRect = () => ({ right: 255, top: 120, bottom: 150 });
  dom.window.dispatchEvent(new dom.window.Event("resize"));
  assert.equal(backendPopover.style.left, "8px");
  assert.equal(backendPopover.style.top, "72px", "the popover is clamped inside a short viewport");
  assert.equal(press("Escape", d.activeElement), false);
  assert.equal(backendPopover.hidden, true);
  assert.equal(backendGear.getAttribute("aria-expanded"), "false");
  assert.equal(d.activeElement, backendGear);
  phase = "active";
  await ui.refresh(true);
  assert.equal(architectGear.disabled, false);
  architectGear.click();
  assert.equal(modelInput.readOnly, true);
  assert.equal(architectCard.querySelector('[role="listbox"]').hidden, true);
  assert.match(architectCard.querySelector(".team-agent-settings-status").textContent, /Luna.*locked/);
  assert.equal(press("Enter"), true);
  assert.equal(posts.length, 1, "a read-only picker cannot submit another setting");
});

test("Teams recovers from a temporary request failure even if the revision did not change", async (t) => {
  const dom = new JSDOM(await readFile(new URL("../web/index.html", import.meta.url), "utf8"));
  t.after(() => dom.window.close());
  const d = dom.window.document;
  const model = { key: "openai/gpt-6.2-sol", label: "Sol", efforts: ["medium"] };
  const settings = { architect: { model: model.key, effort: "medium" } };
  const snapshot = { phase: "idle", revision: 1, settings, modelChoices: [model], roles: [{ id: "architect", name: "Software architect", status: "queued" }] };
  let fetches = 0;
  const ui = mountAgentTeam(dom.window, { onViewChange() {}, api: async (path) => {
    fetches++;
    if (fetches === 1) return snapshot;
    assert.match(path, /revision=1/);
    if (fetches === 2) throw new TypeError("Connection interrupted");
    if (fetches === 3) return { revision: 1 };
    throw Object.assign(new Error("Expired"), { status: 410 });
  } });
  await ui.refresh();
  d.getElementById("team-view-toggle").click();
  const gear = d.querySelector(".team-agent-gear");
  assert.equal(gear.disabled, false);
  await ui.refresh();
  assert.equal(gear.disabled, true);
  await ui.refresh();
  assert.equal(gear.disabled, false);
  await ui.refresh();
  await ui.refresh();
  assert.equal(fetches, 4, "an expired listener is not polled again");
  assert.equal(gear.disabled, true);
});

test("Main-chat-managed role transcripts and results route the user back to Main chat", async (t) => {
  const dom = new JSDOM(await readFile(new URL("../web/index.html", import.meta.url), "utf8"));
  t.after(() => dom.window.close());
  const d = dom.window.document;
  const $ = (id) => d.getElementById(id);
  let snapshot = { mainChatManaged: true, phase: "active", revision: 1, round: 1,
    roles: [{ id: "architect", name: "Software architect", status: "paused", report: "Need a decision" }] };
  const ui = mountAgentTeam(dom.window, { onViewChange() {}, api: async (_path, body) => {
    assert.equal(body, undefined, "observing or leaving Teams must not submit instructions");
    return snapshot;
  } });
  await ui.refresh();
  $("team-view-toggle").click();
  d.querySelector('.team-card[data-role="architect"]').click();
  assert.equal($("team-direction"), null);
  assert.match($("team-blocker-note").textContent, /Need a decision\s+See Main chat for the next step/);
  d.querySelector('.team-card[data-role="lead"]').click();
  assert.equal($("team-panel").hidden, false);
  assert.equal($("team-conversation").hidden, true);
  snapshot = { ...snapshot, phase: "done", revision: 2, roles: [{ id: "architect", name: "Software architect", status: "done" }],
    workspace: { cwd: "/tmp/team" }, result: { files: "", diff: "" },
    taskBrief: { markdown: "Add **compact mode**", html: "<p>Add <strong>compact mode</strong></p>" } };
  await ui.refresh(true);
  $("team-context-tab").click();
  assert.equal($("team-task-brief").querySelector("strong").textContent, "compact mode");
  $("team-roster-tab").click();
  assert.equal($("team-result").hidden, true);
  $("team-open-result").click();
  assert.equal($("team-result").hidden, false);
  assert.equal($("team-result-brief").querySelector("strong").textContent, "compact mode");
  $("team-result-back").click();
  assert.equal($("team-panel").hidden, false);
  assert.equal($("team-result").hidden, true);
  assert.equal($("team-setup"), null);
});

test("the sidebar opens the selected role transcript without offering a direction form", async (t) => {
  const dom = new JSDOM(await readFile(new URL("../web/index.html", import.meta.url), "utf8"));
  t.after(() => dom.window.close());
  const d = dom.window.document;
  const posts = [];
  const snapshot = { phase: "active", revision: 1, taskId: "task-pause", roles: [
    { id: "backend", name: "Backend implementer", status: "working" },
    { id: "frontend", name: "Frontend implementer", status: "done" },
    { id: "architect", name: "Software architect", status: "paused", report: "Need a decision", pause: 1 },
    { id: "testLead", name: "Test Lead", status: "queued" },
  ] };
  const ui = mountAgentTeam(dom.window, { onViewChange() {}, api: async (path, body) => {
    if (body) { posts.push(body); return { ok: true }; }
    const role = new URL(path, "http://localhost").searchParams.get("role");
    return { ...snapshot, messages: role ? [{ who: "Agent", text: `Notes for ${role} <img src=x onerror=alert(1)>` }] : undefined };
  } });
  await ui.refresh();
  assert.equal(d.getElementById("team-attention-dot").hidden, false);
  const toggle = d.getElementById("team-view-toggle");
  toggle.click();
  assert.equal(d.querySelectorAll(".team-card svg").length, 5);
  const [lead, backend, architect] = ["lead", "backend", "architect"].map((role) => d.querySelector(`.team-card[data-role="${role}"]`));
  const thread = d.getElementById("team-transcript");
  backend.click();
  await turn();
  assert.match(thread.textContent, /Notes for backend/);
  architect.click();
  assert.doesNotMatch(thread.textContent, /Notes for backend/);
  await turn();
  assert.match(thread.textContent, /Notes for architect/);
  assert.equal(thread.querySelector("img"), null);
  assert.equal(d.getElementById("team-direction"), null);
  assert.match(d.getElementById("team-blocker-note").textContent, /Need a decision\s+See Main chat for the next step/);
  assert.equal(d.getElementById("team-blocker-note").hidden, false);
  assert.deepEqual(posts, [], "reading either transcript does not send direction");
  lead.click();
  assert.equal(ui.viewingTeam(), false);
  assert.equal(d.getElementById("team-conversation").hidden, true);
  assert.equal(d.getElementById("team-panel").hidden, false);
  backend.click();
  toggle.click();
  assert.equal(ui.viewingTeam(), false);
  assert.equal(d.getElementById("team-conversation").hidden, true);
  assert.equal(d.getElementById("team-panel").hidden, true);
  assert.equal(d.getElementById("chat-tools-content").hidden, false);
});
