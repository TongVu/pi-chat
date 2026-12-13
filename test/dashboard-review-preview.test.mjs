import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { startDashboardReviewPreview } from "./preview-dashboard-review.mjs";

async function waitFor(check, message) {
  for (let i = 0; i < 150; i++) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(message);
}

function connectTo(url) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: url.hostname, port: Number(url.port) });
    socket.once("error", reject);
    socket.once("connect", () => { socket.destroy(); resolve(); });
    socket.setTimeout(2000, () => socket.destroy(new Error("Loopback connect timed out")));
  });
}

test("The integrated review preview runs offline on fixtures and cleans up on close", async (t) => {
  let releaseReviewers;
  const drainGate = new Promise(resolve => { releaseReviewers = resolve; });
  const preview = await startDashboardReviewPreview({ waitForReviewerDrain: () => drainGate });
  const originalPath = process.env.PATH;
  let dom;
  t.after(async () => {
    releaseReviewers();
    dom?.window.close();
    try { await preview.close(); }
    finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });
  const { dashboard, root, host, scratch, quickCalls, roles, aborts, drains } = preview;
  assert.notEqual(root, host);
  const url = new URL(dashboard.url);
  assert.equal(url.hostname, "127.0.0.1");
  const [page, asset] = await Promise.all([fetch(url), fetch(new URL("/dashboard.js", url))]);
  assert.equal(page.status, 200);
  assert.equal(asset.status, 200);
  dom = new JSDOM(await page.text(), { url: dashboard.url, runScripts: "outside-only" });
  const { document } = dom.window;
  const dialog = document.getElementById("review-dialog");
  dialog.showModal = function () { this.open = true; };
  dialog.close = function () { this.open = false; };
  let pauseDashboardReads = false;
  let eligibilityRequest;
  const dashboardReads = new Set();
  const reviewRequests = [];
  dom.window.fetch = (path, options = {}) => {
    const target = new URL(path, url.origin);
    assert.equal(target.origin, url.origin, "the preview UI stays on loopback");
    const dashboardRead = target.pathname === "/api/dashboard";
    if (dashboardRead && pauseDashboardReads) return Promise.reject(new Error("Dashboard refresh paused in fixture."));
    const headers = { ...(options.headers ?? {}), ...(options.method === "POST" ? { Origin: url.origin } : {}) };
    const request = fetch(target, { ...options, headers });
    if (dashboardRead) {
      dashboardReads.add(request);
      void request.then(() => dashboardReads.delete(request), () => dashboardReads.delete(request));
    } else {
      reviewRequests.push({ path, method: options.method, body: options.body, authorization: headers.Authorization });
      if (pauseDashboardReads && path === "/api/session/review-team" && options.method === "POST") {
        eligibilityRequest = request.then(response => ({ status: response.status }), error => ({ error }));
      }
    }
    return request;
  };
  dom.window.eval(await asset.text());
  const action = () => document.querySelector('.card [data-place="review"]');
  await waitFor(action, "real dashboard fixture card did not render");
  assert.equal(preview.quotaReads, 1, "the dashboard read used the preview quota stub");
  action().click();
  document.getElementById("review-submit").click();
  await waitFor(() => document.getElementById("review-status").textContent.includes("Starting an independent reviewer."), "Quick preview did not complete");
  assert.deepEqual(quickCalls, [[root, "Synthetic Review Preview"]]);
  assert.equal(roles.length, 0, "Quick must not capture or start Team roles");

  function submitTeam(intent) {
    document.getElementById("review-cancel").click();
    action().click();
    document.querySelector('[data-review-mode="team"]').click();
    document.getElementById("review-intent").value = intent;
    document.getElementById("review-submit").click();
  }
  submitTeam("Review synthetic marker");
  await waitFor(() => document.getElementById("review-status").textContent.includes("partial or failed"), "Main fixture report did not complete");
  assert.deepEqual(roles.map(item => item.role), ["architect", "testLead", "main"]);
  assert.ok(roles.every(item => item.packet.diff.includes("synthetic review marker") && item.packet.files.includes("marker.txt")));
  assert.ok(roles.every(item => !item.packet.diff.includes("synthetic host-only marker")));
  assert.ok(roles.every(item => !item.packet.files.includes("new.txt")), "the preview marker is tracked; genuine untracked capture has its own required selections");
  const report = document.getElementById("review-report");
  assert.equal(report.querySelectorAll(".review-report-section h3").length, 5);
  assert.match(report.textContent, /Role failures: testLead: Reviewer failed or timed out\./);
  assert.match(report.textContent, /Packet evidence \(marker\.txt\): synthetic review marker/);
  assert.match(report.textContent, /Tests were not run/);
  assert.equal(report.querySelector("script"), null);
  assert.equal(quickCalls.length, 1, "Team did not launch Quick");

  submitTeam("keep pending");
  const pendingRoles = () => roles.filter(item => item.packet.intent === "keep pending");
  await waitFor(() => pendingRoles().length === 2, "both pending preview roles must start");

  // A second pending job exercises capture shutdown, not just worker shutdown.
  // Only the first cached raw diff in a private view stalls; every other call
  // forwards unchanged arguments to the trusted system Git on the fixture.
  const bin = join(scratch, "shutdown-bin");
  await mkdir(bin);
  const childRecord = join(bin, "pending-child.json");
  const eligibilityArmed = join(bin, "eligibility-armed");
  const eligibilityRecord = join(bin, "eligibility-child.json");
  const eligibilityCalls = join(bin, "eligibility-calls.jsonl");
  await writeFile(join(bin, "git"), `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { appendFileSync, existsSync, writeFileSync, renameSync } = require('node:fs');
const args = process.argv.slice(2);
const eligibility = args.includes('--no-optional-locks') && existsSync(${JSON.stringify(eligibilityArmed)});
if (eligibility) appendFileSync(${JSON.stringify(eligibilityCalls)}, JSON.stringify(args) + '\\n');
if (eligibility && args.includes('rev-parse') && args.includes('--show-toplevel')) {
  const file = ${JSON.stringify(eligibilityRecord)};
  writeFileSync(file + '.tmp', JSON.stringify({ pid: process.pid, cwd: process.cwd() }));
  renameSync(file + '.tmp', file);
  setInterval(() => {}, 1000);
} else if (process.env.GIT_DIR && args.includes('diff') && args.includes('--cached') && args.includes('--raw')) {
  const file = ${JSON.stringify(childRecord)};
  writeFileSync(file + '.tmp', JSON.stringify({ pid: process.pid, view: process.env.GIT_DIR }));
  renameSync(file + '.tmp', file);
  setInterval(() => {}, 1000);
} else {
  const run = spawnSync('/usr/bin/git', args, { cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'ignore'] });
  if (run.stdout) process.stdout.write(run.stdout);
  process.exitCode = run.status ?? 1;
}
`, { mode: 0o700 });
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  submitTeam("keep capture pending");
  const child = await waitFor(async () => {
    const data = await readFile(childRecord, "utf8").catch(error => { if (error.code !== "ENOENT") throw error; });
    return data && JSON.parse(data);
  }, "preview capture did not reach a child holding its private Git view");
  await access(child.view);
  assert.doesNotThrow(() => process.kill(child.pid, 0), "capture child is alive before shutdown");
  await connectTo(url);

  // A third UI submission must still be in eligibility, before a job exists.
  // Isolate the Git gate from periodic card refreshes, but leave the review
  // dialog active to observe how the real UI handles interrupted admission.
  pauseDashboardReads = true;
  await Promise.allSettled([...dashboardReads]);
  await writeFile(eligibilityArmed, "armed");
  const admissionIndex = reviewRequests.length;
  submitTeam("keep eligibility pending");
  assert.ok(eligibilityRequest, "the UI made the authenticated admission request");
  const admission = reviewRequests[admissionIndex];
  assert.equal(admission.path, "/api/session/review-team");
  assert.equal(admission.method, "POST");
  assert.equal(admission.authorization, `Bearer ${url.hash.slice(1)}`);
  assert.deepEqual(JSON.parse(admission.body), { id: "synthetic-preview-session", intent: "keep eligibility pending" });
  const eligibilityChild = await waitFor(async () => {
    const data = await readFile(eligibilityRecord, "utf8").catch(error => { if (error.code !== "ENOENT") throw error; });
    return data && JSON.parse(data);
  }, "authenticated Team admission did not reach the pre-job eligibility child");
  assert.equal(eligibilityChild.cwd, root);
  assert.doesNotThrow(() => process.kill(eligibilityChild.pid, 0), "eligibility child is alive before shutdown");
  assert.equal(document.getElementById("review-submit").disabled, true, "Team submission remains pending during admission");
  assert.equal(roles.some(item => item.packet.intent === "keep eligibility pending"), false);

  let closed = false;
  const closing = preview.close();
  void closing.then(() => { closed = true; }, () => {});
  try {
    assert.equal(preview.close(), closing, "concurrent closes await the same cleanup");
    await waitFor(() => aborts.length === 2, "preview close did not abort both pending reviewers");
    assert.deepEqual([...aborts].sort(), ["architect", "testLead"]);
    assert.equal(drains.length, 0);
    assert.equal(closed, false, "close waits for reviewers to finish after abort");
    await waitFor(() => {
      try { process.kill(eligibilityChild.pid, 0); return false; }
      catch (error) { if (error.code === "ESRCH") return true; throw error; }
    }, "close did not drain the pre-job eligibility child");
    const scopeCalls = (await readFile(eligibilityCalls, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(scopeCalls, [["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"]], "cancellation prevents every follow-on eligibility Git spawn");
    await access(scratch);
  } finally { releaseReviewers(); }
  await closing;
  assert.deepEqual([...drains].sort(), ["architect", "testLead"], "workers drained before close resolved");
  const eligibilityOutcome = await eligibilityRequest;
  assert.ok(eligibilityOutcome.error || eligibilityOutcome.status >= 400, "an in-flight admission cannot start Team after close");
  await waitFor(() => !document.getElementById("review-submit").disabled, "interrupted admission did not settle in the UI");
  const admissionStatus = document.getElementById("review-status").textContent;
  assert.ok(admissionStatus, "interrupted admission displays a status");
  assert.doesNotMatch(admissionStatus, /Capturing|report/i);
  if (eligibilityOutcome.error) assert.equal(admissionStatus, eligibilityOutcome.error.message);
  assert.equal(document.querySelector('[data-review-mode="team"]').getAttribute("aria-pressed"), "true");
  assert.equal(report.childElementCount, 0, "interrupted admission produces no report");
  assert.deepEqual(reviewRequests.slice(admissionIndex), [admission], "interrupted Team admission does not poll, navigate, or fall back to Quick");
  assert.throws(() => process.kill(eligibilityChild.pid, 0), { code: "ESRCH" }, "close waited for the pre-job eligibility child to exit");
  assert.equal(roles.some(item => item.packet.intent === "keep eligibility pending" || item.packet.intent === "keep capture pending" || (item.packet.intent === "keep pending" && item.role === "main")), false);
  assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" }, "close waited for the capture child to exit");
  await assert.rejects(access(child.view), { code: "ENOENT" }, "private capture view is gone");
  await assert.rejects(access(scratch), { code: "ENOENT" }, "preview fixture and shim are gone");
  await assert.rejects(connectTo(url), { code: "ECONNREFUSED" }, "the listener is closed");
  assert.equal(preview.close(), closing, "close is idempotent after completion");
  await preview.close();
});
