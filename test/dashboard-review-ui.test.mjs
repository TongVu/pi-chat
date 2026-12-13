import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { canStartQuickReview, kittyDashboardTarget } from "../src/resume-chat.ts";
import { startDashboard } from "../src/dashboard.ts";

const html = await readFile(new URL("../web/dashboard.html", import.meta.url), "utf8");
const script = await readFile(new URL("../web/dashboard.js", import.meta.url), "utf8");
const tooltips = await readFile(new URL("../web/tooltips.js", import.meta.url), "utf8");
const fixture = (canVerify = true) => ({ id: "fixture", cwd: "/synthetic/worktree", name: "Fixture", modified: Date.now(), status: "saved", action: "resume", canVerify });
async function dashboard(t, sessions = [fixture()], failPaths = []) {
  const dom = new JSDOM(html, { url: "http://127.0.0.1:3456/#synthetic", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { document } = dom.window;
  document.getElementById("review-dialog").showModal = function () { this.open = true; };
  document.getElementById("review-dialog").close = function () { this.open = false; };
  const requests = [];
  dom.window.fetch = async (path, options = {}) => {
    requests.push({ path, options });
    if (failPaths.includes(path)) return { ok: false, json: async () => ({ error: "Synthetic request failure" }) };
    if (path === "/api/dashboard") return { ok: true, json: async () => ({ sessions, projects: ["/synthetic/worktree"] }) };
    if (path === "/api/session/verify") return { ok: true, json: async () => ({ message: "Quick simulated" }) };
    if (path === "/api/session/review-team" && options.method === "POST") return { ok: true, json: async () => ({ job: "fixture-job" }) };
    if (path === "/api/session/review-team?job=fixture-job") return { ok: true, json: async () => ({ status: "partial", packetOnly: true, partialCoverage: true, failedRoles: ["testLead"], roleFailures: [{ role: "testLead", reason: "Synthetic role failure" }], unrunTests: true, unreviewed: [{ path: "unsafe.txt", reason: "unsafe path" }], report: { whatChanged: "Synthetic only", whatChangedEvidence: "synthetic evidence", whatChangedEvidencePath: "fixture.txt", readingOrder: ["fixture.txt"], findings: [{ title: "<img src=x>", path: "fixture.txt", trigger: "fixture trigger", consequence: "fixture consequence", evidence: "synthetic evidence" }], unreviewedAreas: ["fixture omission"], remainingChecks: ["Run checks later"] } }) };
    return { ok: true, json: async () => ({ message: "Opened" }) };
  };
  dom.window.eval(`${tooltips}\n${script}`);
  for (let i = 0; i < 20 && !document.querySelector(".card"); i++) await new Promise(resolve => setTimeout(resolve, 0));
  return { dom, document, requests };
}
const click = (dom, node) => node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function waitFor(check, message) {
  for (let i = 0; i < 100; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
  assert.fail(message);
}

test("Review changes stays in place and defaults to the existing Quick request", async (t) => {
  const { dom, document, requests } = await dashboard(t);
  const card = document.querySelector(".card");
  assert.deepEqual([...card.querySelector(".row").children].map(node => node.textContent), [card.querySelector("time").textContent, "Review changes", "Resume chat"]);
  const action = card.querySelector('[data-place="review"]');
  click(dom, action);
  assert.equal(document.getElementById("review-dialog").open, true);
  assert.equal(document.querySelector('[data-review-mode="quick"]').getAttribute("aria-pressed"), "true");
  assert.equal(document.getElementById("review-team-options").hidden, true);
  const reviewCalls = () => requests.filter(item => item.path.includes("review-team") || item.path.includes("/verify"));
  assert.equal(reviewCalls().length, 0);
  click(dom, document.getElementById("review-submit"));
  await tick();
  const calls = reviewCalls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/api/session/verify");
  assert.equal(calls[0].options.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].options.body), { id: "fixture" });
  click(dom, document.getElementById("review-cancel"));
  click(dom, action);
  assert.equal(document.querySelector('[data-review-mode="quick"]').getAttribute("aria-pressed"), "true");
  assert.equal(document.getElementById("review-team-options").hidden, true);
  assert.equal(reviewCalls().length, 1, "reopening dispatches nothing");
});

test("Team starts only after explicit selection intent and submission", async (t) => {
  const { dom, document, requests } = await dashboard(t);
  click(dom, document.querySelector('[data-place="review"]'));
  click(dom, document.querySelector('[data-review-mode="team"]'));
  click(dom, document.getElementById("review-submit"));
  await tick();
  assert.equal(requests.some(item => item.path.includes("review-team")), false, "blank intent cannot start Team review");
  document.getElementById("review-intent").value = "Review this synthetic change";
  click(dom, document.getElementById("review-cancel"));
  click(dom, document.querySelector('[data-place="review"]'));
  assert.equal(document.querySelector('[data-review-mode="quick"]').getAttribute("aria-pressed"), "true", "Team mode is not remembered");
  click(dom, document.querySelector('[data-review-mode="team"]'));
  document.getElementById("review-intent").value = "Review this synthetic change";
  assert.equal(requests.some(item => item.path.includes("review-team")), false);
  const submit = document.getElementById("review-submit");
  click(dom, submit);
  click(dom, document.querySelector('[data-review-mode="team"]'));
  assert.equal(submit.disabled, true, "reselecting the active mode does not unlock an in-flight submission");
  await waitFor(() => document.querySelector("#review-report .review-disclosure"), "Team report did not render");
  const starts = requests.filter(item => item.path === "/api/session/review-team" && item.options.method === "POST");
  assert.equal(starts.length, 1);
  assert.deepEqual(JSON.parse(starts[0].options.body), { id: "fixture", intent: "Review this synthetic change" });
  assert.equal(requests.some(item => item.path === "/api/session/verify"), false);
  assert.match(document.getElementById("review-report").textContent, /Role failures: testLead: Synthetic role failure/);
  assert.match(document.getElementById("review-report").textContent, /Tests were not run/);
  assert.match(document.getElementById("review-report").textContent, /Trigger: fixture trigger/);
  assert.match(document.getElementById("review-report").textContent, /Consequence: fixture consequence/);
  assert.match(document.getElementById("review-report").textContent, /Packet evidence \(fixture.txt\): synthetic evidence/);
  assert.equal(document.querySelector("#review-report img"), null, "markup-shaped report data is rendered as text");

  const failedModes = await dashboard(t, [fixture()], ["/api/session/verify", "/api/session/review-team"]);
  click(failedModes.dom, failedModes.document.querySelector('[data-place="review"]'));
  click(failedModes.dom, failedModes.document.getElementById("review-submit"));
  await tick();
  assert.match(failedModes.document.getElementById("review-status").textContent, /Synthetic request failure/);
  assert.equal(failedModes.requests.some(item => item.path.includes("review-team")), false, "Quick launch failure does not fall through to Team");
  click(failedModes.dom, failedModes.document.querySelector('[data-review-mode="team"]'));
  failedModes.document.getElementById("review-intent").value = "synthetic error path";
  click(failedModes.dom, failedModes.document.getElementById("review-submit"));
  await tick();
  assert.match(failedModes.document.getElementById("review-status").textContent, /Synthetic request failure/);
  assert.equal(failedModes.requests.filter(item => item.path === "/api/session/verify").length, 1, "Team start failure does not fall back to Quick");
  assert.equal(failedModes.requests.filter(item => item.path === "/api/session/review-team").length, 1);
  assert.equal(failedModes.document.querySelector('[data-review-mode="team"]').getAttribute("aria-pressed"), "true");
});

test("Ineligible cards expose no review control or Team dispatch path", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "pi-review-eligibility-ui-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const root = join(scratch, "worktree"), plain = join(scratch, "plain-directory");
  await mkdir(root); await mkdir(plain);
  const git = (...args) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
  git("init", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  await writeFile(join(root, "fixture.txt"), "synthetic eligibility\n"); git("add", "fixture.txt"); git("commit", "-m", "fixture");
  const target = kittyDashboardTarget({ KITTY_WINDOW_ID: "7", KITTY_LISTEN_ON: "unix:/synthetic/kitty.sock" });
  const cases = [
    ["macOS Terminal", "darwin", undefined, true],
    ["qualifying Linux Kitty", "linux", target, true],
    ["nonqualifying Linux", "linux", undefined, false],
    ["unsupported platform", "win32", target, false],
  ];
  for (const [label, platform, kitty, expectedQuick] of cases) {
    const capable = canStartQuickReview(platform, kitty);
    assert.equal(capable, expectedQuick, `${label} production Quick capability`);
    const dispatches = [];
    const sessions = [
      { id: "eligible", cwd: root, path: "/synthetic/transcript.jsonl", name: "Eligible fixture", modified: new Date() },
      { id: "eligible-also", cwd: root, path: "/synthetic/another.jsonl", name: "Same worktree", modified: new Date() },
      { id: "ineligible", cwd: plain, path: "/synthetic/other.jsonl", name: "No worktree", modified: new Date() },
    ];
    const dashboardServer = await startDashboard({
      list: async () => sessions,
      presenceDir: join(scratch, `${label}-live`), ownerDir: join(scratch, `${label}-owners`), bookmarkDir: join(scratch, `${label}-bookmarks`),
      readQuota: async () => undefined,
      verifyChat: capable ? async () => {} : undefined,
      teamReview: async input => { dispatches.push(input); return { report: "synthetic" }; },
    });
    try {
      const url = new URL(dashboardServer.url), token = url.hash.slice(1);
      const headers = { Authorization: `Bearer ${token}`, Origin: url.origin, "Content-Type": "application/json" };
      const trace = join(scratch, `${platform}-${expectedQuick}-eligibility.trace`);
      const originalTrace = process.env.GIT_TRACE;
      let state;
      process.env.GIT_TRACE = trace;
      try { state = await (await fetch(`${url.origin}/api/dashboard`, { headers })).json(); }
      finally { if (originalTrace === undefined) delete process.env.GIT_TRACE; else process.env.GIT_TRACE = originalTrace; }
      const traceText = await readFile(trace, "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error; });
      const bases = traceText.split("\n").filter(line => line.includes("built-in: git merge-base HEAD main"));
      assert.equal(bases.length, expectedQuick ? 1 : 0, `${label} shares the Git eligibility probe between cards in one worktree`);
      for (const id of ["eligible", "eligible-also"]) {
        assert.equal(state.sessions.find(item => item.id === id).canVerify, expectedQuick ? true : undefined, `${label} capability reaches dashboard card data`);
      }
      assert.equal(state.sessions.find(item => item.id === "ineligible").canVerify, undefined, `${label} unusable worktree is ineligible`);
      const dom = new JSDOM(html, { url: dashboardServer.url, runScripts: "outside-only" });
      t.after(() => dom.window.close());
      const dialog = dom.window.document.getElementById("review-dialog");
      dialog.showModal = function () { this.open = true; };
      dialog.close = function () { this.open = false; };
      dom.window.fetch = (path, options = {}) => fetch(new URL(path, url.origin), {
        ...options, headers: { ...(options.headers ?? {}), ...(options.method === "POST" ? { Origin: url.origin } : {}) },
      });
      dom.window.eval(`${tooltips}\n${script}`);
      await waitFor(() => dom.window.document.querySelectorAll(".card").length === 3, `${label} rendered all production fixture cards`);
      const cards = [...dom.window.document.querySelectorAll(".card")];
      const actionFor = id => cards.find(card => card.querySelector(`button.open[data-id="${id}"]`))?.querySelector('[data-place="review"]');
      for (const id of ["eligible", "eligible-also"]) assert.equal(Boolean(actionFor(id)), expectedQuick, `${label} card action follows production capability`);
      // Missing card -> undefined; a rendered card without the control -> null.
      assert.equal(actionFor("ineligible"), null, `${label} ineligible card exists but has no Quick or Team-only action`);
      const direct = await fetch(`${url.origin}/api/session/review-team`, { method: "POST", headers, body: JSON.stringify({ id: "ineligible", intent: "synthetic" }) });
      assert.equal(direct.status, expectedQuick ? 404 : 501, `${label} direct Team start rejects an unavailable card or dashboard`);
      assert.deepEqual(dispatches, [], `${label} ineligible direct request dispatches no reviewer`);
    } finally { await dashboardServer.close(); }
  }
});

test("Review controls never open the card while ordinary navigation still works", async (t) => {
  const { dom, document, requests } = await dashboard(t);
  click(dom, document.querySelector('[data-place="review"]'));
  click(dom, document.querySelector('[data-review-mode="team"]'));
  document.getElementById("review-intent").value = "synthetic";
  click(dom, document.getElementById("review-submit"));
  await new Promise(resolve => setTimeout(resolve, 600));
  click(dom, document.getElementById("review-cancel"));
  click(dom, document.querySelector('[data-place="review"]'));
  click(dom, document.getElementById("review-submit"));
  await tick();
  click(dom, document.getElementById("review-cancel"));
  assert.equal(requests.filter(item => item.path === "/api/open").length, 0, "review submission does not navigate");
  click(dom, document.querySelector(".card h3"));
  await tick();
  click(dom, document.querySelector("button.open"));
  await tick();
  assert.equal(requests.filter(item => item.path === "/api/open").length, 2, "card body and Open each preserve ordinary navigation");
  assert.equal(requests.filter(item => item.path === "/api/session/verify").length, 1);
  assert.equal(requests.filter(item => item.path === "/api/session/review-team" && item.options.method === "POST").length, 1);
});

test("Delayed review responses cannot overwrite a reopened session or changed mode", async (t) => {
  const sessions = [fixture(true), { ...fixture(true), id: "fixture-b", name: "Fixture B" }];
  const { dom, document } = await dashboard(t, sessions);
  let jobNumber = 0;
  const pendingPolls = [];
  dom.window.fetch = (path, options = {}) => {
    if (path === "/api/session/review-team" && options.method === "POST") {
      jobNumber++;
      return Promise.resolve({ ok: true, json: async () => ({ job: `job-${jobNumber}` }) });
    }
    if (path.startsWith("/api/session/review-team?job=")) return new Promise(resolve => pendingPolls.push(resolve));
    if (path === "/api/session/verify") return Promise.resolve({ ok: true, json: async () => ({ message: "Quick B finished" }) });
    return Promise.resolve({ ok: true, json: async () => ({ message: "Opened" }) });
  };
  const reportResponse = () => ({ ok: true, json: async () => ({ status: "complete", packetOnly: true, unrunTests: true, report: { whatChanged: "Stale result", whatChangedEvidence: "synthetic evidence", whatChangedEvidencePath: "fixture.txt", readingOrder: [], findings: [], unreviewedAreas: [], remainingChecks: [] } }) });
  const openAction = id => document.querySelector(`.card button[data-place="review"][data-id="${id}"]`);

  click(dom, openAction("fixture"));
  click(dom, document.querySelector('[data-review-mode="team"]'));
  document.getElementById("review-intent").value = "A intent";
  click(dom, document.getElementById("review-submit"));
  await waitFor(() => pendingPolls.length === 1, "Team A did not reach its delayed poll");
  click(dom, document.getElementById("review-cancel"));
  click(dom, openAction("fixture-b"));
  click(dom, document.getElementById("review-submit"));
  await tick();
  assert.equal(document.getElementById("review-status").textContent, "Quick B finished");
  pendingPolls[0](reportResponse());
  await tick();
  assert.equal(document.getElementById("review-status").textContent, "Quick B finished");
  assert.doesNotMatch(document.getElementById("review-report").textContent, /Stale result/);

  click(dom, document.querySelector('[data-review-mode="team"]'));
  document.getElementById("review-intent").value = "B intent";
  click(dom, document.getElementById("review-submit"));
  await waitFor(() => pendingPolls.length === 2, "Team B did not reach its delayed poll");
  click(dom, document.querySelector('[data-review-mode="quick"]'));
  pendingPolls[1](reportResponse());
  await tick();
  assert.equal(document.getElementById("review-status").textContent, "");
  assert.doesNotMatch(document.getElementById("review-report").textContent, /Stale result/);
});

test("Quick and Team request errors stay in their selected mode", async (t) => {
  const { dom, document, requests } = await dashboard(t, [fixture()], ["/api/session/verify", "/api/session/review-team"]);
  click(dom, document.querySelector('[data-place="review"]'));
  click(dom, document.getElementById("review-submit"));
  await tick();
  assert.match(document.getElementById("review-status").textContent, /Synthetic request failure/);
  assert.equal(requests.some(item => item.path.includes("review-team")), false);
  click(dom, document.querySelector('[data-review-mode="team"]'));
  document.getElementById("review-intent").value = "synthetic";
  click(dom, document.getElementById("review-submit"));
  await tick();
  assert.match(document.getElementById("review-status").textContent, /Synthetic request failure/);
  assert.equal(requests.filter(item => item.path === "/api/session/verify").length, 1);
});
