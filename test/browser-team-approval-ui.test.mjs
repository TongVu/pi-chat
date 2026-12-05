import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";
import { JSDOM } from "jsdom";
import { renderMarkdown } from "../src/markdown.ts";
import { startChatServer } from "../src/server.ts";
import { startChatPage } from "../web/app.js";
import { mountAgentTeam } from "../web/chat/team.js";

const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const logo = await readFile(new URL("../web/logo.png", import.meta.url));
const tooltips = new Script(await readFile(new URL("../web/tooltips.js", import.meta.url), "utf8"));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const packet = (requestId) => {
  const architectReasoning = "## Architect review\n\n- inspect candidate\n\n[good](https://example.com) [bad](javascript:alert(1)) <img src=x onerror=alert(1)>";
  const testLeadRationale = "## Test Lead rationale\n\n- verify behavior\n\n<img src=x onerror=alert(1)>";
  return { requestId, worktree: "/tmp/candidate", candidateId: "candidate-A", round: 2,
  architectReasoning, architectReasoningMarkdown: renderMarkdown(architectReasoning),
  testLeadRationale, testLeadRationaleMarkdown: renderMarkdown(testLeadRationale),
  changedFiles: [{ path: "test/example.test.mjs", status: "M", start: 0, end: 17 }, { path: "outside-preview.js", status: "M", start: null, end: null }], diff: "+assert.ok(true)\n", truncated: true,
  checks: [{ id: "direct-check", observe: "Run named assertion.", expected: "It passes.", selection: { file: "test/example.test.mjs", name: "checks behavior" } }],
  plans: [{ executable: "/usr/bin/node", args: ["--test", "--test-name-pattern", "checks behavior", "test/example.test.mjs"] }] };
};

async function mounted(t, { afterTeam, repair } = {}) {
  const dom = new JSDOM(html, { url: "http://127.0.0.1:12345/?tab=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa#test-token", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { window } = dom, document = window.document;
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.fetch = async () => ({ ok: true, arrayBuffer: async () => logo });
  tooltips.runInContext(dom.getInternalVMContext());
  let teamGets = 0;
  const posts = [];
  const chatFetch = async (path, body) => {
    const json = (data) => ({ ok: true, json: async () => data });
    if (path === "/api/response") return json({ mode: "chat", protocol: 2, cursor: null, messages: [], busy: false, team: true, teamPolling: { revision: 1, active: true } });
    if (path.startsWith("/api/team?")) {
      teamGets++;
      const value = afterTeam?.(teamGets) ?? { phase: "active", revision: teamGets, taskId: "task", round: 2, maxRounds: 3, mainChatManaged: true,
        roles: [{ id: "testLead", name: "Test Lead", status: "paused" }], repair, acceptanceChecks: [],
        verification: { status: "awaiting" }, verificationApproval: { requestId: "request-A", state: "pending" } };
      return json(value);
    }
    if (path.startsWith("/api/team/verification-approval?")) return json(packet("request-A"));
    if (path === "/api/team/verification-approval") { posts.push(body); return json({ requestId: body.requestId, receipt: { decision: body.decision, message: body.decision === "approve" ? "Approval recorded. Tests may run; no changes are applied." : "Declined; checks were not run." } }); }
    if (path === "/api/activity") return json({ sessions: [] });
    return json({});
  };
  window.fetch = async (path, options = {}) => {
    if (path === "/logo.png") return { ok: true, arrayBuffer: async () => logo };
    assert.equal(options.headers?.Authorization, "Bearer test-token");
    return chatFetch(path, options.body ? JSON.parse(options.body) : undefined);
  };
  await startChatPage(window, { tooltipFactory: window.createTooltips });
  await tick(); await tick();
  return { window, document, $, posts };
  function $(id) { return document.getElementById(id); }
}
async function openReview(f) {
  f.$("team-view-toggle").click();
  await tick(); await tick();
  assert.equal(f.$("team-result-actions").hidden, false, "a pending verification decision reveals the action row");
  assert.equal(f.$("team-open-approval").hidden, false);
  f.$("team-open-approval").click();
  await tick(); await tick();
}

test("Teams shows an unverified browser review with candidate diffs and exact host test plans", async (t) => {
  const f = await mounted(t);
  await openReview(f);
  assert.equal(f.$("team-approval").hidden, false);
  assert.match(f.$("team-approval-status").textContent, /Awaiting your decision/);
  assert.equal(f.$("team-approval-worktree").textContent, "/tmp/candidate");
  assert.equal(f.$("team-approval-candidate").textContent, "candidate-A");
  assert.equal(f.$("team-approval-round").textContent, "2");
  assert.ok(f.$("team-approval-architect").querySelector("h2"));
  assert.ok(f.$("team-approval-testlead").querySelector("h2"));
  assert.equal(f.$("team-approval-architect").querySelector('a[href="https://example.com/"]')?.textContent, "good");
  assert.equal(f.$("team-approval-architect").querySelectorAll("a").length, 1);
  assert.equal(f.$("team-approval-architect").querySelector("img, [onerror]"), null);
  assert.equal(f.$("team-approval-testlead").querySelector("img"), null);
  assert.match(f.$("team-approval-diffs").textContent, /assert\.ok/);
  const [shown, unavailable] = f.$("team-approval-diffs").querySelectorAll("details");
  assert.equal(shown.open, false, "file diffs are expandable");
  assert.equal(unavailable.querySelector("pre").textContent, "Diff unavailable for this file.");
  assert.match(f.$("team-approval-plans").textContent, /test\/example\.test\.mjs · checks behavior/);
  assert.match(f.$("team-approval-plans").textContent, /\/usr\/bin\/node/);
  assert.match(f.$("team-approval-plans").textContent, /--test-name-pattern/);
  assert.match(f.$("team-approval-plans").textContent, /checks behavior/);
  assert.match(f.$("team-approval-plans").textContent, /It passes/);
  assert.match(f.$("team-approval-limits").textContent, /truncated/);
  assert.match(f.document.body.textContent, /local user/);
  assert.match(f.document.body.textContent, /not sandboxed/i);
  assert.match(f.document.body.textContent, /unverified/i);
  assert.equal(f.document.querySelectorAll("#team-approval textarea").length, 0);
  assert.equal(f.document.querySelectorAll('input[name="team-approval-decision"]:checked').length, 0);
});

test("Expanded Teams approval renders safe Markdown for the current packet only", async (t) => {
  const id = (requestId) => requestId === "request-A" ? "candidate-A" : "candidate-B";
  const makePacket = (requestId) => ({ ...packet(requestId), candidateId: id(requestId),
    architectReasoning: [`## ${id(requestId)} Architect`, "", "- reviewed the current candidate", "", "[good](https://example.com) [bad](javascript:alert(1)) <img src=x onerror=alert(1)>"].join("\n"),
    testLeadRationale: [`## ${id(requestId)} Test Lead`, "", "- scoped check", "", "[safe](https://example.com) [unsafe](javascript:alert(1)) <img src=x onerror=alert(1)>"].join("\n"),
  });
  let state = { requestId: "request-A", revision: 1, pause: 1 }, delayedFinish, submits = 0;
  const binding = () => ({ taskId: "task-A", round: 2, stage: "verification", pause: state.pause, candidateId: id(state.requestId) });
  const team = {
    snapshot: () => ({ phase: "active", revision: state.revision, taskId: "task-A", round: 2, maxRounds: 3, roles: [], settings: {}, modelChoices: [],
      acceptanceChecks: [], verification: { status: "awaiting", binding: binding() }, mainChatManaged: true }),
    verificationApproval: {
      snapshot: () => ({ requestId: state.requestId, state: "pending" }),
      async packet(requestId) { return requestId === state.requestId ? makePacket(requestId) : undefined; },
      decide() { submits++; return { message: "Recorded." }; },
    },
  };
  const server = await startChatServer({ chat: { team }, closeTeamOnClose: false });
  t.after(server.close);
  const url = new URL(server.url), origin = url.origin;
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: origin };
  const api = async (path, body) => {
    const response = await fetch(new URL(path, origin), { method: body ? "POST" : "GET",
      headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status });
    if (!body && path.includes("verification-approval?") && path.includes("request-A")) {
      return new Promise((resolve) => { delayedFinish = () => resolve(data); });
    }
    return data;
  };
  const dom = new JSDOM(html, { url: server.url });
  t.after(() => dom.window.close());
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  const ui = mountAgentTeam(dom.window, { api, onViewChange() {} });
  await ui.refresh(true);
  dom.window.document.getElementById("team-view-toggle").click();
  dom.window.document.getElementById("team-open-approval").click();
  for (let i = 0; i < 20 && !delayedFinish; i++) await tick();
  assert.equal(typeof delayedFinish, "function", "approval packet was fetched from the authenticated API");
  state = { requestId: "request-B", revision: 2, pause: 2 };
  await ui.refresh(true);
  assert.equal(dom.window.document.getElementById("team-approval").hidden, true, "superseding the request closes the older packet");
  delayedFinish();
  for (let i = 0; i < 3; i++) await tick();
  assert.doesNotMatch(dom.window.document.getElementById("team-approval").textContent, /candidate-A/);
  const currentPacket = await api("/api/team/verification-approval?requestId=request-B");
  assert.match(currentPacket.architectReasoning, /candidate-B Architect/);
  assert.match(currentPacket.testLeadRationale, /candidate-B Test Lead/);
  assert.match(currentPacket.architectReasoningMarkdown.html, /<h2>candidate-B Architect<\/h2>/);
  assert.equal(currentPacket.candidateId, "candidate-B");
  assert.match(currentPacket.diff, /assert\.ok/);
  dom.window.document.getElementById("team-open-approval").click();
  const architect = dom.window.document.getElementById("team-approval-architect");
  const testLead = dom.window.document.getElementById("team-approval-testlead");
  for (let i = 0; i < 50 && !architect.querySelector("h2"); i++) await tick();
  assert.ok(architect.querySelector("h2"));
  assert.ok(testLead.querySelector("h2"));
  assert.match(architect.textContent, /candidate-B Architect/);
  assert.match(testLead.textContent, /candidate-B Test Lead/);
  assert.equal(architect.querySelectorAll("a").length, 1);
  assert.equal(architect.querySelector("img, [onerror]"), null);
  assert.equal(testLead.querySelectorAll("a").length, 1);
  assert.equal(testLead.querySelector("img, [onerror]"), null);
  assert.equal(dom.window.document.querySelectorAll("#team-approval textarea").length, 0);
  assert.equal(submits, 0, "opening review never submits a decision");
  assert.equal(currentPacket.architectReasoning.includes("javascript:"), true, "raw Architect prose remains unchanged");
  assert.equal(currentPacket.testLeadRationale.includes("javascript:"), true, "raw Test Lead prose remains unchanged");
});

test("Teams browser decisions require explicit submission and recover receipts without resending", async (t) => {
  const f = await mounted(t, { repair: { dispatched: 16, limit: 16, noProgress: 0, stop: "budget", lastMeaningful: "workspace content edited", pending: "read" } });
  await openReview(f);
  assert.match(f.$("team-status").textContent, /round budget exhausted.*16\/16 dispatched; no-progress streak 0.*workspace content edited.*Last pending operation: read/);
  assert.match(f.$("team-attention").textContent, /Awaiting verification/);
  assert.equal(f.$("team-apply-result").hidden, true);
  const approve = f.document.querySelector('input[name="team-approval-decision"][value="approve"]');
  const decline = f.document.querySelector('input[name="team-approval-decision"][value="decline"]');
  assert.equal(approve.checked || decline.checked, false);
  assert.equal(f.$("team-approval-submit").disabled, true);
  approve.click();
  assert.equal(f.$("team-approval-submit").disabled, false);
  assert.deepEqual(f.posts, [], "selecting a choice does not submit");
  f.$("team-approval-submit").click();
  await tick(); await tick();
  assert.deepEqual(f.posts, [{ requestId: "request-A", decision: "approve" }]);
  assert.match(f.$("team-approval-receipt").textContent, /Approval recorded/);
  assert.equal(f.$("team-approval-submit").disabled, true);
  assert.equal(f.$("team-apply-result").hidden, true, "execution approval does not expose Apply");
  f.$("team-approval-back").click();
  assert.equal(f.$("team-approval").hidden, true);
});

test("Apply rejected for candidate drift refreshes the panel without promising an available review", async (t) => {
  let changed = false;
  const f = await mounted(t, { afterTeam: revision => ({
    phase: changed ? "active" : "done", taskId: "task", round: 2, revision, roles: [],
    verification: { status: changed ? "changed" : "verified" },
    ...(!changed && { result: { files: "", diff: "", changedFiles: [] }, applyToken: "verified-token" }),
  }) });
  const originalFetch = f.window.fetch;
  const attempts = [];
  f.window.fetch = async (path, options = {}) => {
    if (path === "/api/team" && options.method === "POST") {
      assert.equal(options.headers.Authorization, "Bearer test-token");
      attempts.push(JSON.parse(options.body));
      changed = true;
      return { ok: false, status: 400, json: async () => ({ error: "The workspace changed after review." }) };
    }
    return originalFetch(path, options);
  };
  f.$("team-view-toggle").click();
  f.$("team-apply-result").click();
  assert.equal(f.$("team-apply-dialog").open, true);
  assert.deepEqual(attempts, [], "opening the confirmation does not apply");
  f.$("team-apply-confirm").click();
  await tick(); await tick();
  assert.deepEqual(attempts, [{ action: "apply", taskId: "task", round: 2, applyToken: "verified-token" }]);
  assert.match(f.$("team-apply-status").textContent, /workspace changed after review.*review the current team state/);
  assert.doesNotMatch(f.$("team-apply-status").textContent, /still available/);
  assert.equal(f.$("team-task-checks-status").textContent, "Candidate changed · re-review required");
  assert.equal(f.$("team-result-actions").hidden, true);
  f.$("team-apply-confirm").click();
  assert.match(f.$("team-apply-status").textContent, /stale/);
  assert.equal(attempts.length, 1, "the invalidated confirmation cannot send a second request");
});

test("Declining is an explicit mutually exclusive UI decision", async (t) => {
  const f = await mounted(t);
  f.$("chat-input").value = "Keep my unsent note";
  await openReview(f);
  const approve = f.document.querySelector('input[name="team-approval-decision"][value="approve"]');
  const decline = f.document.querySelector('input[name="team-approval-decision"][value="decline"]');
  decline.click();
  assert.equal(approve.checked, false);
  assert.equal(decline.checked, true);
  assert.deepEqual(f.posts, []);
  f.$("team-approval-submit").click();
  await tick(); await tick();
  assert.deepEqual(f.posts, [{ requestId: "request-A", decision: "decline" }]);
  assert.equal(f.$("chat-input").value, "Keep my unsent note");
  assert.match(f.$("team-approval-receipt").textContent, /Declined; checks were not run/);
});

test("An uncertain decision response refreshes its receipt without resubmitting", async (t) => {
  let postCount = 0;
  const f = await mounted(t, { afterTeam: count => ({ phase: "active", revision: count, taskId: "task", round: 2, roles: [], acceptanceChecks: [],
    verification: { status: "awaiting" }, verificationApproval: count >= 3 ? { requestId: "request-A", state: "declined", receipt: { decision: "decline", message: "Declined; checks were not run." } } : { requestId: "request-A", state: "pending" } }) });
  await openReview(f);
  f.document.querySelector('input[name="team-approval-decision"][value="decline"]').click();
  const originalFetch = f.window.fetch;
  // The endpoint records the decision, then simulates the response being lost; the next status read has the receipt.
  f.window.fetch = async (path, options = {}) => {
    if (path === "/api/team/verification-approval" && options.method === "POST") { postCount++; throw new Error("simulated lost response"); }
    return originalFetch(path, options);
  };
  f.$("team-approval-submit").click();
  await tick(); await tick(); await tick();
  assert.equal(postCount, 1);
  assert.match(f.$("team-approval-receipt").textContent, /Declined; checks were not run/);
});

async function mountReplacementScenario(t, { holdPacket = false } = {}) {
  const { window } = new JSDOM(html, { url: "http://127.0.0.1:12345/" });
  t.after(() => window.close());
  const $ = id => window.document.getElementById(id);
  const held = Promise.withResolvers(), posts = [];
  let requestId = "request-A", candidateId = "candidate-A", repairing = false, declined = false, status = "awaiting", revision = 1, pause = 1;
  const team = mountAgentTeam(window, { onViewChange() {}, async api(path, body) {
    if (path.startsWith("/api/team?")) return { phase: "active", revision, taskId: "task", round: 2,
      roles: repairing ? [{ id: "frontend", name: "Frontend implementer", status: "working" }] : [], acceptanceChecks: [],
      verification: repairing ? undefined : { status, binding: { taskId: "task", round: 2, stage: "verify", pause, candidateId } },
      verificationApproval: repairing
        ? { requestId, state: "completed", receipt: { decision: "approve", message: "Execution finished for the previous candidate." } }
        : declined ? { requestId, state: "declined", receipt: { decision: "decline", message: "Declined; checks were not run." } }
        : { requestId, state: "pending" } };
    if (path.startsWith("/api/team/verification-approval?")) {
      const id = new URL(path, window.location.href).searchParams.get("requestId");
      return holdPacket && id === "request-A" ? held.promise : { ...packet(id), candidateId };
    }
    posts.push(body);
    const receipt = { requestId: body.requestId, receipt: { decision: body.decision, message: `Decision for ${body.requestId}` } };
    return body.requestId === "request-A" ? held.promise : receipt;
  } });
  await team.refresh(true);
  $("team-view-toggle").click();
  $("team-open-approval").click();
  await tick();
  assert.equal(team.viewingTeam(), true, "Main recognizes the standalone approval as a Teams view");
  return { $, held, posts, team, approve: window.document.querySelector('input[value="approve"]'),
    async startRepair() { repairing = true; revision++; await team.refresh(true); },
    async recordDecline() { declined = true; status = "not-run"; revision++; await team.refresh(true); },
    async requestFreshGate() { status = "awaiting"; pause++; revision++; await team.refresh(true); },
    async replace({ sameCandidate = false } = {}) {
      repairing = declined = false;
      requestId = "request-B";
      if (!sameCandidate) { candidateId = "candidate-B"; pause++; }
      revision++;
      await team.refresh(true);
    } };
}

test("Teams requires a separate browser decision after reopening a declined verification", async (t) => {
  const f = await mountReplacementScenario(t);
  await f.recordDecline();
  assert.match(f.$("team-approval-receipt").textContent, /Declined; checks were not run/);
  assert.equal(f.$("team-approval-submit").disabled, true);
  await f.requestFreshGate();
  assert.equal(f.team.viewingTeam(), false, "the new pause supersedes the receipt even though the candidate is unchanged");
  assert.equal(f.$("team-approval-receipt").hidden, true);
  assert.equal(f.$("team-open-approval").hidden, true, "the fresh gate has not yet staged an invocation");
  assert.equal(f.$("team-apply-result").hidden, true);
  await f.replace({ sameCandidate: true });
  assert.equal(f.$("team-open-approval").hidden, false);
  f.$("team-open-approval").click();
  await tick();
  assert.equal(f.$("team-approval-candidate").textContent, "candidate-A");
  assert.equal(f.$("team-approval-receipt").hidden, true);
  assert.equal(f.$("team-approval-submit").disabled, true);
  assert.deepEqual(f.posts, [], "opening the fresh gate and reviewing the invocation submit nothing");
  f.approve.click();
  assert.deepEqual(f.posts, [], "selecting Approve does not submit");
  f.$("team-approval-submit").click();
  await tick();
  assert.deepEqual(f.posts, [{ requestId: "request-B", decision: "approve" }]);
  assert.equal(f.$("team-apply-result").hidden, true);
});

test("Teams ignores a superseded packet fetch", async (t) => {
  const f = await mountReplacementScenario(t, { holdPacket: true });
  await f.replace();
  f.$("team-open-approval").click();
  await tick();
  f.held.resolve(packet("request-A"));
  await tick();
  assert.equal(f.$("team-approval-candidate").textContent, "candidate-B");
  assert.equal(f.$("team-approval-error").textContent, "");
  assert.equal(f.$("team-approval-submit").disabled, true);
  assert.deepEqual(f.posts, []);
});

test("A delayed decision receipt never decides the replacement request", async (t) => {
  const f = await mountReplacementScenario(t);
  f.approve.click();
  f.$("team-approval-submit").click();
  assert.deepEqual(f.posts, [{ requestId: "request-A", decision: "approve" }]);
  await f.startRepair();
  assert.equal(f.team.viewingTeam(), false, "the old approval view closes when the host clears verification for a repair");
  assert.equal(f.$("team-open-approval").hidden, true);
  assert.equal(f.$("team-result-actions").hidden, true, "repair clears the unavailable action row");
  assert.equal(f.$("team-approval-candidate").textContent, "");
  assert.equal(f.$("team-approval-receipt").hidden, true);
  assert.equal(f.$("team-apply-result").hidden, true);
  await f.replace();
  assert.equal(f.$("team-open-approval").hidden, false);
  assert.equal(f.approve.checked, false);
  assert.equal(f.$("team-approval-submit").disabled, true);
  f.$("team-open-approval").click();
  await tick();
  f.held.resolve({ requestId: "request-A", receipt: { decision: "approve", message: "Decision for request-A" } });
  await tick();
  assert.equal(f.$("team-approval-candidate").textContent, "candidate-B");
  assert.equal(f.$("team-approval-receipt").hidden, true);
  assert.equal(f.$("team-approval-status").textContent, "Awaiting your decision");
  f.approve.click();
  f.$("team-approval-submit").click();
  await tick();
  assert.deepEqual(f.posts, [{ requestId: "request-A", decision: "approve" }, { requestId: "request-B", decision: "approve" }]);
  assert.equal(f.$("team-approval-receipt").textContent, "Decision for request-B");
  f.$("team-approval-back").click();
  assert.equal(f.team.viewingTeam(), false);
});
