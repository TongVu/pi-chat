import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";
import { JSDOM } from "jsdom";
import { startChatPage } from "../web/app.js";
import { mountAgentTeam } from "../web/chat/team.js";

const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const logo = await readFile(new URL("../web/logo.png", import.meta.url));
const tooltips = new Script(await readFile(new URL("../web/tooltips.js", import.meta.url), "utf8"));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const packet = (requestId) => ({ requestId, worktree: "/tmp/candidate", candidateId: "candidate-A", round: 2,
  architectReasoning: "Architect reviewed the integrated candidate.", testLeadRationale: "This direct assertion checks the behavior.",
  changedFiles: [{ path: "test/example.test.mjs", status: "M", start: 0, end: 17 }, { path: "outside-preview.js", status: "M", start: null, end: null }], diff: "+assert.ok(true)\n", truncated: true,
  checks: [{ id: "direct-check", observe: "Run named assertion.", expected: "It passes.", selection: { file: "test/example.test.mjs", name: "checks behavior" } }],
  plans: [{ executable: "/usr/bin/node", args: ["--test", "--test-name-pattern", "checks behavior", "test/example.test.mjs"] }] });

async function mounted(t, { afterTeam } = {}) {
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
        roles: [], acceptanceChecks: [], verification: { status: "awaiting" }, verificationApproval: { requestId: "request-A", state: "pending" } };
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
  assert.match(f.$("team-approval-architect").textContent, /Architect reviewed/);
  assert.match(f.$("team-approval-testlead").textContent, /direct assertion/);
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

test("Teams browser decisions require explicit submission and recover receipts without resending", async (t) => {
  const f = await mounted(t);
  await openReview(f);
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
  f.$("team-approval-back").click();
  assert.equal(f.$("team-approval").hidden, true);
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
  let requestId = "request-A";
  const team = mountAgentTeam(window, { onViewChange() {}, async api(path, body) {
    if (path.startsWith("/api/team?")) return { phase: "active", revision: 1, taskId: "task", round: 2, roles: [], acceptanceChecks: [],
      verification: { status: "awaiting" }, verificationApproval: { requestId, state: "pending" } };
    if (path.startsWith("/api/team/verification-approval?")) {
      const id = new URL(path, window.location.href).searchParams.get("requestId");
      return holdPacket && id === "request-A" ? held.promise : { ...packet(id), candidateId: `candidate-${id.at(-1)}` };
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
  return { $, held, posts, team, approve: window.document.querySelector('input[value="approve"]'), async replace() { requestId = "request-B"; await team.refresh(true); } };
}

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
  await f.replace();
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
