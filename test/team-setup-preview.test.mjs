import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

async function waitFor(observe, failure, timeout = 8_000) {
  const deadline = performance.now() + timeout;
  do {
    const value = await observe();
    if (value) return value;
    await delay(30);
  } while (performance.now() < deadline);
  assert.fail(typeof failure === "function" ? failure() : failure);
}

test("Teams preview serves candidate assets and completes an offline fixture task", { timeout: 25_000 }, async (t) => {
  const root = new URL("../", import.meta.url);
  const preload = [];
  if (process.env.PI_CHAT_VERIFICATION_CANDIDATE === await realpath(fileURLToPath(root))) {
    // The approved runner resolves candidate dependencies from its host install.
    // Its process-local hook does not survive spawn: pass only the same host preload,
    // not the parent test flags or a dependency loader from the candidate checkout.
    const loader = process.execArgv.find((arg, i, args) =>
      args[i - 1] === "--import" && isAbsolute(arg) && basename(arg) === "team-check-loader.mjs");
    assert.ok(loader, "The bound preview smoke test needs the approved host dependency loader in process.execArgv");
    preload.push("--import", loader);
  }
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "pi-chat-preview-smoke-")));
  const child = spawn(process.execPath, [...preload, "docs/mockups/team-setup-preview.mjs"], {
    cwd: fileURLToPath(root), env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch }, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "", ended = false;
  child.stdout.setEncoding("utf8").on("data", (text) => { stdout += text; });
  child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
  child.on("error", (error) => { stderr += String(error); });
  const closed = new Promise((resolve) => child.once("close", (code, signal) => {
    ended = true;
    resolve({ code, signal });
  }));
  t.after(async () => {
    if (!ended) {
      child.kill("SIGTERM");
      await Promise.race([closed, delay(2_000, undefined, { ref: false })]);
      if (!ended) child.kill("SIGKILL");
    }
    await closed;
    await rm(scratch, { recursive: true, force: true });
  });
  const link = await waitFor(() => {
    if (ended) assert.fail(`Preview exited before it printed a URL: ${stderr}`);
    return stdout.match(/^(http:\/\/127\.0\.0\.1:\d+\/[^\s]+)\r?\n/m)?.[1];
  }, () => `Preview did not print a loopback URL: ${stderr}`);
  const url = new URL(link);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  const read = async (path, body) => {
    const response = await fetch(new URL(path, url), { headers, signal: AbortSignal.timeout(8_000),
      ...(body && { method: "POST", body: JSON.stringify(body) }) });
    assert.ok(response.ok, `${path} returned ${response.status}: ${response.ok ? "" : await response.clone().text()}`);
    return response;
  };
  const api = async (path, body) => (await read(path, body)).json();
  const snapshot = () => api("/api/team");
  const send = (text) => api("/api/chat", { requestId: randomUUID(), text });
  for (const [route, asset] of [[url, "index.html"], ["/chat/team.js", "chat/team.js"], ["/chat/team.css", "chat/team.css"],
    ["/chat/team-pets.js", "chat/team-pets.js"], ["/chat/helpers.js", "chat/helpers.js"], ["/chat/helpers.css", "chat/helpers.css"]]) {
    assert.equal(await (await read(route)).text(), await readFile(new URL(`web/${asset}`, root), "utf8"), `${asset} must come from the candidate`);
  }
  const helpers = await api("/api/helpers");
  assert.equal(helpers.enabled, true);
  assert.equal(helpers.requestId, undefined);
  assert.ok(Object.keys(helpers.cards).length > 0);
  assert.ok(Object.values(helpers.cards).every(({ status }) => status === "ready"));
  for (const { model, effort } of Object.values(helpers.profiles)) {
    assert.ok(helpers.models.some(({ key, efforts }) => key === model && efforts.includes(effort)), "offline card settings resolve the default profile");
  }
  assert.equal((await api("/api/response")).helpersRevision, helpers.revision);

  const original = await snapshot();
  assert.equal(original.phase, "idle");
  assert.equal((await send("Start preview task: Show the status and round")).ok, true);
  let lastState;
  const awaiting = await waitFor(async () => {
    lastState = await snapshot();
    return lastState.verification?.status === "awaiting" && lastState;
  }, () => `The fixture did not reach candidate-bound verification (${lastState?.phase}): ${lastState?.issue || lastState?.roles.find(({ status }) => status === "paused")?.report || stderr}`);
  assert.equal(awaiting.result, undefined);
  assert.equal(awaiting.applyToken, undefined);
  const architect = await api("/api/team?role=architect");
  assert.match(architect.messages[0].text, /Define the smallest viable design/);
  assert.match(architect.messages[0].text, /Team handoffs \(internal\):\nNone yet\./);
  const testLead = await api("/api/team?role=testLead");
  assert.match(testLead.messages[0].text, /design: Software architect: simulated handoff/);
  const staged = awaiting.acceptanceChecks[0];
  assert.deepEqual(staged.selection, { file: "status.test.mjs", name: "the view renders the fixture API status and round" });

  const worktree = await realpath(awaiting.workspace.cwd);
  assert.ok(worktree.startsWith(`${scratch}${sep}`), "run only against the disposable fixture");
  const checkout = join(dirname(dirname(worktree)), "fixture");
  const baseAPI = await readFile(join(checkout, "api.js"), "utf8");
  assert.match(baseAPI, /Not started/);
  assert.equal((await send("Verify preview candidate")).ok, true);
  const verified = await snapshot();
  assert.equal(verified.phase, "done", JSON.stringify({ issue: verified.issue, verification: verified.verification }));
  assert.equal(verified.verification.status, "verified");
  assert.deepEqual(verified.verification.binding, awaiting.verification.binding);
  assert.equal(verified.verification.results.length, 1);
  assert.equal(verified.verification.results[0].status, "pass");
  assert.equal(verified.verification.results[0].id, staged.id);
  assert.ok(verified.verification.results[0].details.includes(`one selected test passed (${staged.selection.name})`));
  assert.match(verified.result.diff, /Ready/);
  assert.ok(verified.applyToken);
  assert.equal(await readFile(join(checkout, "api.js"), "utf8"), baseAPI, "verification did not apply even to the fixture");

  assert.equal((await send("Discard team result")).ok, true);
  const discarded = await snapshot();
  assert.equal(discarded.disposition, "discarded");
  assert.equal(discarded.canStart, true);
  assert.equal(discarded.applyToken, undefined);
  assert.equal((await send("Start preview task: A fresh fixture task")).ok, true);
  const next = await waitFor(async () => {
    const state = await snapshot();
    return state.phase === "active" && state.taskId !== verified.taskId && state;
  }, "A new task did not start after discard");
  assert.equal(next.round, 1);
  assert.equal(next.brief, "A fresh fixture task");
  assert.notEqual(next.workspace.cwd, awaiting.workspace.cwd);
  assert.equal(next.result, undefined);
});
