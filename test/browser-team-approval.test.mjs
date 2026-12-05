import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTeamBrowserApproval } from "../src/team-browser-approval.ts";
import { createBrowserTeamHarness } from "./team-browser-approval-harness.mjs";

const postDecision = (f, requestId, decision, extras = {}) => fetch(`${f.base}/api/team/verification-approval`, {
  method: "POST", headers: f.headers, body: JSON.stringify({ requestId, decision, ...extras }),
});
const envelope = (pause = 1) => ({ verification: { taskId: "task", round: 1, stage: "verify", pause, candidateId: "candidate" }, sessionId: "session", branch: 4 });

test("Browser Teams approval stays pending across turn end and listener reopen beyond sixty seconds", async (t) => {
  const h = await createBrowserTeamHarness(t);
  await h.start("Stage the exact browser approval fixture");
  const before = h.team().snapshot();
  const toolResult = await h.tools.get("pi_chat_team").execute("verify", {
    taskId: before.taskId, round: before.round, pause: before.verification.binding.pause,
    verify: { stage: "verify", candidateId: before.verification.binding.candidateId,
      tests: [{ id: h.check.id, ...h.check.selection }] },
  }, undefined, undefined, h.ctx);
  assert.match(toolResult.content[0].text, /awaiting the operator's explicit decision/);
  h.handlers.get("agent_end")(); // originating Main turn ends; staged decision is session-owned
  const summary = async (base = h.base, headers = h.headers) => (await fetch(`${base}/api/team`, { headers })).json();
  const requestId = (await summary()).verificationApproval.requestId;
  const clock = t.mock.timers;
  clock.enable({ apis: ["setTimeout"], now: 0 });
  clock.tick(61_000);
  const firstPacket = await fetch(`${h.base}/api/team/verification-approval?requestId=${requestId}`, { headers: h.headers });
  assert.equal(firstPacket.status, 200);
  const packet = await firstPacket.json();
  assert.equal(packet.candidateId, before.verification.binding.candidateId);
  assert.equal(packet.plans[0].executable, process.execPath);
  assert.ok(packet.plans[0].args.some(value => value.endsWith(h.check.selection.file)));
  assert.equal(h.team().snapshot().verification.status, "awaiting");
  assert.equal(h.team().snapshot().applyToken, undefined);
  assert.equal(await readFile(h.marker, "utf8").catch(() => undefined), undefined);
  const reopened = await h.reopen();
  const reopenedSummary = await summary(reopened.base, reopened.headers);
  assert.equal(reopenedSummary.verificationApproval.requestId, requestId);
  assert.equal(reopenedSummary.verificationApproval.state, "pending");
  const resumed = await fetch(`${reopened.base}/api/team/verification-approval?requestId=${requestId}`, { headers: reopened.headers });
  assert.equal(resumed.status, 200);
  assert.equal((await resumed.json()).candidateId, packet.candidateId);
});

test("Browser Teams approval requires the authentic Main handoff and a protected operator request", async (t) => {
  const h = await createBrowserTeamHarness(t);
  await h.start("Require authenticated operator approval", { activate: false });
  const pending = h.team().snapshot();
  const boundRequest = { taskId: pending.taskId, round: pending.round, pause: pending.verification.binding.pause,
    verify: { stage: "verify", candidateId: pending.verification.binding.candidateId, tests: [{ id: h.check.id, ...h.check.selection }] } };
  const verify = (params) => h.tools.get("pi_chat_team").execute("verify", params, undefined, undefined, h.ctx);
  await assert.rejects(() => verify(boundRequest), /authentic current Main verification handoff/);
  assert.equal(await readFile(h.marker, "utf8").catch(() => undefined), undefined);
  h.activateVerification();
  await assert.rejects(() => verify({ ...boundRequest, evidence: [{ id: h.check.id, status: "pass" }] }), /Supplied evidence is not accepted/);
  await assert.rejects(() => h.tools.get("pi_chat_team").execute("verify", {
    taskId: pending.taskId, round: pending.round, pause: pending.verification.binding.pause,
    verify: { stage: "verify", candidateId: pending.verification.binding.candidateId, tests: [{ id: h.check.id, file: h.check.selection.file, name: "substituted candidate test" }] },
  }, undefined, undefined, h.ctx), /exactly match the frozen required plan/);
  assert.equal((await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json()).verificationApproval, undefined,
    "substituted selection did not stage any browser request");
  await verify(boundRequest);
  const summary = await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json();
  const id = summary.verificationApproval.requestId;
  const packet = await (await fetch(`${h.base}/api/team/verification-approval?requestId=${id}`, { headers: h.headers })).json();
  assert.equal(packet.candidateId, pending.verification.binding.candidateId);
  assert.deepEqual(packet.checks, [h.check]);
  assert.equal((await fetch(`${h.base}/api/team/verification-approval?requestId=${id}`)).status, 401);
  assert.equal((await fetch(`${h.base}/api/team/verification-approval?requestId=${id}`, { headers: { ...h.headers, Authorization: "Bearer retired-token" } })).status, 401);
  assert.equal((await postDecision({ ...h, headers: { ...h.headers, Origin: "http://other.invalid" } }, id, "approve")).status, 403);
  assert.equal((await fetch(`${h.base}/api/team/verification-approval`, { method: "POST", headers: { ...h.headers, "Content-Type": "text/plain" }, body: JSON.stringify({ requestId: id, decision: "approve" }) })).status, 403);
  assert.equal((await postDecision(h, id, "approve", { command: "node evil.js" })).status, 400);
  assert.equal((await postDecision(h, id, "approve", { results: [{ status: "pass" }] })).status, 400);
  const after = await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json();
  assert.equal(after.verificationApproval.state, "pending");
  assert.equal(h.team().snapshot().verification.status, "awaiting");
  assert.equal(await readFile(h.marker, "utf8").catch(() => undefined), undefined);
});

test("Concurrent browser approvals launch only the bound Node test once", async (t) => {
  const h = await createBrowserTeamHarness(t);
  await h.start("Run only the frozen candidate test");
  const pending = h.team().snapshot();
  const toolResult = await h.tools.get("pi_chat_team").execute("verify", {
    taskId: pending.taskId, round: pending.round, pause: pending.verification.binding.pause,
    verify: { stage: "verify", candidateId: pending.verification.binding.candidateId,
      tests: [{ id: h.check.id, ...h.check.selection }] },
  }, undefined, undefined, h.ctx);
  assert.match(toolResult.content[0].text, /Browser verification request/);
  const summary = await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json();
  const id = summary.verificationApproval.requestId;
  const packet = await (await fetch(`${h.base}/api/team/verification-approval?requestId=${id}`, { headers: h.headers })).json();
  assert.equal(packet.plans.length, 1);
  assert.equal(packet.plans[0].executable, process.execPath);
  assert.ok(packet.plans[0].args.some(value => value.endsWith(h.check.selection.file)));
  assert.ok(packet.plans[0].args.includes(`--test-name-pattern=^${h.check.selection.name}$`));
  const responses = await Promise.all([postDecision(h, id, "approve"), postDecision(h, id, "approve")]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 400]);
  for (let i = 0; i < 500 && h.team().snapshot().phase !== "done"; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(h.team().snapshot().verification.status, "verified");
  assert.equal(await readFile(h.marker, "utf8"), "launched\n");
  assert.equal(await readFile(h.siblingMarker, "utf8").catch(() => undefined), undefined);
  assert.equal(await readFile(h.checkout, "utf8"), "original checkout bytes\n");
  assert.equal(h.team().validateApplyToken(h.team().snapshot().applyToken), true);
  const receipt = await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json();
  assert.equal(receipt.verificationApproval.receipt.decision, "approve");
});

test("Browser decline records a receipt and tells Main without execution or repair", async (t) => {
  const h = await createBrowserTeamHarness(t);
  await h.start("Decline verification without assigning repair");
  const pending = h.team().snapshot();
  const promptCount = h.prompts.length;
  await h.tools.get("pi_chat_team").execute("verify", {
    taskId: pending.taskId, round: pending.round, pause: pending.verification.binding.pause,
    verify: { stage: "verify", candidateId: pending.verification.binding.candidateId, tests: [{ id: h.check.id, ...h.check.selection }] },
  }, undefined, undefined, h.ctx);
  const summary = await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json();
  const requestId = summary.verificationApproval.requestId;
  assert.equal(summary.verificationApproval.state, "pending");
  assert.equal(h.prompts.length, promptCount);
  assert.equal(await readFile(h.marker, "utf8").catch(() => undefined), undefined);
  const response = await postDecision(h, requestId, "decline");
  assert.equal(response.status, 200);
  assert.equal((await response.json()).receipt.decision, "decline");
  for (let i = 0; i < 200 && h.team().snapshot().verification.status === "awaiting"; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(h.team().snapshot().verification.status, "not-run");
  assert.match(h.team().snapshot().verification.results[0].details, /operator declined/);
  const handoff = h.deliveries.findLast(({ message }) => message.customType === "pi-chat-team-blocker");
  assert.ok(handoff);
  assert.match(handoff.message.content, /not a code defect/);
  for (const target of [{}, { returnTo: "frontend" }]) {
    await assert.rejects(() => h.tools.get("pi_chat_team").execute("direction", {
      taskId: pending.taskId, round: pending.round, pause: pending.verification.binding.pause,
      role: "testLead", text: "Repair the underlying implementation", ...target,
    }, undefined, undefined, h.ctx), /execution approval and trust are prerequisites/);
  }
  assert.equal(h.prompts.length, promptCount);
  assert.equal(h.team().snapshot().repair.dispatched, 0);
  assert.equal(h.team().snapshot().disposition, undefined);
  assert.equal(h.team().snapshot().applyToken, undefined);
  assert.equal(await readFile(h.marker, "utf8").catch(() => undefined), undefined);
  assert.notEqual((await postDecision(h, requestId, "approve")).status, 200);

  const coordinate = (params) => h.tools.get("pi_chat_team").execute("call", params, undefined, undefined, h.ctx);
  const text = "Request fresh Teams verification";
  const freshRequest = { taskId: pending.taskId, round: pending.round, pause: pending.verification.binding.pause,
    role: "testLead", text, userDecision: true };
  const ledger = h.team().snapshot().repair;
  await assert.rejects(() => coordinate(freshRequest), /latest user's exact new substantive decision/);
  h.branch.push({ id: "request-fresh-browser-verification", type: "message", message: { role: "user", content: text } });
  h.ctx.isProjectTrusted = () => false;
  await assert.rejects(() => coordinate(freshRequest), /Restore project trust/);
  h.ctx.isProjectTrusted = () => true;
  const requests = await Promise.allSettled([coordinate(freshRequest), coordinate(freshRequest)]);
  assert.equal(requests.filter(({ status }) => status === "fulfilled").length, 1);
  assert.match(requests.find(({ status }) => status === "rejected").reason.message, /no longer current/);
  const fresh = h.team().snapshot();
  assert.equal(fresh.verification.status, "awaiting");
  assert.notEqual(fresh.verification.binding.pause, pending.verification.binding.pause);
  assert.equal(fresh.verification.binding.candidateId, pending.verification.binding.candidateId);
  assert.deepEqual(fresh.acceptanceChecks, pending.acceptanceChecks);
  assert.deepEqual(fresh.verification.results, []);
  assert.deepEqual(fresh.repair, ledger);
  assert.equal(h.prompts.length, promptCount);
  assert.equal(fresh.applyToken, undefined);
  assert.equal(fresh.disposition, undefined);
  await assert.rejects(() => coordinate(freshRequest), /no longer current/);
  assert.equal((await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json()).verificationApproval.state, "declined");
  const newVerify = { taskId: fresh.taskId, round: fresh.round, pause: fresh.verification.binding.pause,
    verify: { stage: "verify", candidateId: fresh.verification.binding.candidateId, tests: [{ id: h.check.id, ...h.check.selection }] } };
  await assert.rejects(() => coordinate(newVerify), /authentic current Main verification handoff/);
  h.activateVerification();
  await coordinate(newVerify);
  const replacement = (await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json()).verificationApproval;
  assert.equal(replacement.state, "pending");
  assert.notEqual(replacement.requestId, requestId);
  assert.notEqual((await postDecision(h, requestId, "approve")).status, 200);
  assert.equal(await readFile(h.marker, "utf8").catch(() => undefined), undefined);
  assert.equal(await readFile(h.checkout, "utf8"), "original checkout bytes\n");
});

test("Browser decisions cannot cross a task round pause branch or session boundary", async (t) => {
  const h = await createBrowserTeamHarness(t);
  await h.start("Invalidate browser approval on branch navigation");
  const pending = h.team().snapshot();
  await h.tools.get("pi_chat_team").execute("verify", {
    taskId: pending.taskId, round: pending.round, pause: pending.verification.binding.pause,
    verify: { stage: "verify", candidateId: pending.verification.binding.candidateId, tests: [{ id: h.check.id, ...h.check.selection }] },
  }, undefined, undefined, h.ctx);
  const summary = await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json();
  const oldRequestId = summary.verificationApproval.requestId;
  h.handlers.get("session_before_tree")();
  const reopened = await h.reopen({ close: false });
  const replay = await postDecision(reopened, oldRequestId, "approve");
  assert.notEqual(replay.status, 200);
  assert.equal(h.team().snapshot().verification.status, "awaiting");
  assert.equal(await readFile(h.marker, "utf8").catch(() => undefined), undefined);
  assert.equal((await (await fetch(`${reopened.base}/api/team`, { headers: reopened.headers })).json()).verificationApproval.state, "stale");

  const stopped = await createBrowserTeamHarness(t);
  await stopped.start("Invalidate browser request on task stop");
  const active = stopped.team().snapshot();
  await stopped.tools.get("pi_chat_team").execute("verify", {
    taskId: active.taskId, round: active.round, pause: active.verification.binding.pause,
    verify: { stage: "verify", candidateId: active.verification.binding.candidateId, tests: [{ id: stopped.check.id, ...stopped.check.selection }] },
  }, undefined, undefined, stopped.ctx);
  const stopSummary = await (await fetch(`${stopped.base}/api/team`, { headers: stopped.headers })).json();
  const stopRequestId = stopSummary.verificationApproval.requestId;
  const stopResponse = await fetch(`${stopped.base}/api/team`, { method: "POST", headers: stopped.headers,
    body: JSON.stringify({ action: "stop", taskId: active.taskId }) });
  assert.equal(stopResponse.status, 202);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await (await fetch(`${stopped.base}/api/team`, { headers: stopped.headers })).json()).verificationApproval.state, "stale");
  assert.equal(stopped.team().snapshot().phase, "stopped");
  assert.notEqual((await postDecision(stopped, stopRequestId, "approve")).status, 200);
  assert.equal(await readFile(stopped.marker, "utf8").catch(() => undefined), undefined);
});

test("Browser approval rejects candidate drift before launch and before recording evidence", async (t) => {
  const before = await createBrowserTeamHarness(t);
  await before.start("Reject pre-launch candidate drift");
  let pending = before.team().snapshot();
  await before.tools.get("pi_chat_team").execute("verify", {
    taskId: pending.taskId, round: pending.round, pause: pending.verification.binding.pause,
    verify: { stage: "verify", candidateId: pending.verification.binding.candidateId, tests: [{ id: before.check.id, ...before.check.selection }] },
  }, undefined, undefined, before.ctx);
  const first = await (await fetch(`${before.base}/api/team`, { headers: before.headers })).json();
  const packet = await (await fetch(`${before.base}/api/team/verification-approval?requestId=${first.verificationApproval.requestId}`, { headers: before.headers })).json();
  await writeFile(join(before.workspace, before.check.selection.file), `${await readFile(join(before.workspace, before.check.selection.file), "utf8")}\n// changed after review packet`);
  await postDecision(before, first.verificationApproval.requestId, "approve");
  for (let i = 0; i < 200 && before.team().snapshot().verification.status !== "changed"; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(before.team().snapshot().verification.status, "changed");
  assert.equal(before.team().snapshot().result, undefined);
  assert.equal(before.team().snapshot().applyToken, undefined);
  assert.equal(await readFile(before.marker, "utf8").catch(() => undefined), undefined);
  assert.equal(packet.candidateId, pending.verification.binding.candidateId);

  const slowTest = `import test from "node:test"; import assert from "node:assert/strict"; import { appendFile } from "node:fs/promises"; test("browser fixture executes the bound assertion", async () => { await appendFile("__LAUNCH_MARKER__", "launched\\n"); await new Promise(resolve => setTimeout(resolve, 300)); assert.equal(6 * 7, 42); });\n`;
  const during = await createBrowserTeamHarness(t, { candidateTest: slowTest });
  await during.start("Reject candidate drift while its test is running");
  pending = during.team().snapshot();
  await during.tools.get("pi_chat_team").execute("verify", {
    taskId: pending.taskId, round: pending.round, pause: pending.verification.binding.pause,
    verify: { stage: "verify", candidateId: pending.verification.binding.candidateId, tests: [{ id: during.check.id, ...during.check.selection }] },
  }, undefined, undefined, during.ctx);
  const summary = await (await fetch(`${during.base}/api/team`, { headers: during.headers })).json();
  await postDecision(during, summary.verificationApproval.requestId, "approve");
  for (let i = 0; i < 300 && !await readFile(during.marker, "utf8").catch(() => undefined); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(await readFile(during.marker, "utf8"), "launched\n");
  await writeFile(join(during.workspace, during.check.selection.file), `${await readFile(join(during.workspace, during.check.selection.file), "utf8")}\n// changed after spawn before evidence`);
  for (let i = 0; i < 300 && during.team().snapshot().verification.status !== "changed"; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(during.team().snapshot().verification.status, "changed");
  assert.equal(during.team().snapshot().result, undefined);
  assert.equal(during.team().snapshot().applyToken, undefined);
});

test("Browser approval rechecks trust and host plans before each launch and preserves runner limits", async (t) => {
  const h = await createBrowserTeamHarness(t, { multiplePlans: true });
  await h.start("Withdraw trust between separately approved host plans");
  const pending = h.team().snapshot();
  await h.tools.get("pi_chat_team").execute("verify", {
    taskId: pending.taskId, round: pending.round, pause: pending.verification.binding.pause,
    verify: { stage: "verify", candidateId: pending.verification.binding.candidateId, tests: h.checks.map(check => ({ id: check.id, ...check.selection })) },
  }, undefined, undefined, h.ctx);
  const summary = await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json();
  assert.equal(summary.verificationApproval.state, "pending");
  h.ctx.isProjectTrusted = () => !existsSync(h.marker);
  await postDecision(h, summary.verificationApproval.requestId, "approve");
  for (let i = 0; i < 500 && h.team().snapshot().verification.status === "awaiting"; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(h.team().snapshot().verification.status, "not-run");
  assert.equal(h.team().snapshot().verification.results[0].status, "pass");
  assert.equal(h.team().snapshot().verification.results[1].status, "not run");
  assert.equal(await readFile(h.marker, "utf8"), "launched\n", "the first plan completed under trust");
  assert.equal(await readFile(h.secondMarker, "utf8").catch(() => undefined), undefined, "the second plan is blocked at its fresh final guard");
  assert.equal(h.team().snapshot().applyToken, undefined);
  const source = await readFile(new URL("../src/team-checks.ts", import.meta.url), "utf8");
  assert.match(source, /--test-timeout=30000/);
  assert.match(source, /timeout: 45_000/);
});

test("Browser test approval and successful verification never apply candidate changes", async (t) => {
  const h = await createBrowserTeamHarness(t);
  await h.start("Verify without applying candidate changes");
  const pending = h.team().snapshot();
  await h.tools.get("pi_chat_team").execute("verify", {
    taskId: pending.taskId, round: pending.round, pause: pending.verification.binding.pause,
    verify: { stage: "verify", candidateId: pending.verification.binding.candidateId, tests: [{ id: h.check.id, ...h.check.selection }] },
  }, undefined, undefined, h.ctx);
  const summary = await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json();
  const prematureApply = await fetch(`${h.base}/api/team`, { method: "POST", headers: h.headers, body: JSON.stringify({
    action: "apply", taskId: pending.taskId, round: pending.round, applyToken: "not-issued-before-checks",
  }) });
  assert.equal(prematureApply.status, 400);
  assert.equal(await readFile(h.checkout, "utf8"), "original checkout bytes\n");
  await postDecision(h, summary.verificationApproval.requestId, "approve");
  for (let i = 0; i < 500 && h.team().snapshot().phase !== "done"; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const final = h.team().snapshot();
  assert.equal(final.verification.status, "verified");
  assert.equal(h.team().validateApplyToken(final.applyToken), true);
  assert.equal(h.team().validateApplyToken("stale-apply-token"), false);
  assert.equal(await readFile(h.marker, "utf8"), "launched\n");
  assert.equal(await readFile(h.checkout, "utf8"), "original checkout bytes\n");
  assert.equal(final.disposition, undefined, "approval and verification do not apply or discard");
  await assert.rejects(() => h.tools.get("pi_chat_team").execute("finish", {
    taskId: final.taskId, round: final.round, finish: "apply",
  }, undefined, undefined, h.ctx), /Ask the user to confirm in Main chat/);
  assert.equal(await readFile(h.checkout, "utf8"), "original checkout bytes\n");
  assert.equal(h.team().snapshot().disposition, undefined);
  assert.equal(h.team().validateApplyToken(final.applyToken), true, "rejected Main action does not use the token");
  const summaryAfter = await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json();
  assert.match(summaryAfter.verificationApproval.receipt.message, /No changes were applied/);
});

test("terminal permission panel retains its explicit approval timeout and cancel key", async () => {
  const terminal = await readFile(new URL("../src/team-approval.ts", import.meta.url), "utf8");
  assert.match(terminal, /timeoutMs = 60_000/);
  assert.match(terminal, /A Approve \| Esc Cancel/);
  let ran = false;
  const gate = createTeamBrowserApproval({ validate: async () => {}, execute: async () => { ran = true; } });
  const id = gate.stage(envelope(), {}, []);
  gate.invalidate();
  assert.throws(() => gate.decide(id, "approve"), /stale or already recorded/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ran, false);
});

test("Teams keeps explicit terminal verification fallback without switching a pending browser request", async (t) => {
  const h = await createBrowserTeamHarness(t);
  await h.start("Exercise terminal verification fallback");
  const pending = h.team().snapshot();
  await h.closeListener();
  let approved;
  h.ctx.ui.custom = (factory) => new Promise(resolve => {
    const component = factory({ terminal: { rows: 40 }, requestRender() {} }, { fg: (_color, text) => text },
      { matches: (input, key) => input === key }, value => { approved = value; resolve(value); });
    component.render(120);
    component.handleInput("a");
    component.dispose();
  });
  const result = await h.tools.get("pi_chat_team").execute("terminal-verify", {
    taskId: pending.taskId, round: pending.round, pause: pending.verification.binding.pause,
    verify: { stage: "verify", candidateId: pending.verification.binding.candidateId, tests: [{ id: h.check.id, ...h.check.selection }] },
  }, undefined, undefined, h.ctx);
  assert.equal(approved, true);
  assert.match(result.content[0].text, /verified/);
  assert.equal(await readFile(h.marker, "utf8"), "launched\n");
});

test("Closing the listener cannot turn a staged browser request into terminal authorization", async (t) => {
  const h = await createBrowserTeamHarness(t);
  await h.start("Keep the browser decision when the listener closes");
  const { verification: { binding } } = h.team().snapshot();
  const args = { taskId: binding.taskId, round: binding.round, pause: binding.pause,
    verify: { stage: "verify", candidateId: binding.candidateId, tests: [{ id: h.check.id, ...h.check.selection }] } };
  const verify = () => h.tools.get("pi_chat_team").execute("verify", args, undefined, undefined, h.ctx);
  await verify();
  await h.closeListener();
  await assert.rejects(verify(), /authentic current Main verification handoff/);
  assert.equal(h.team().snapshot().verification.status, "awaiting");
  assert.equal(existsSync(h.marker), false);
  const reopened = await h.reopen({ close: false });
  const summary = await (await fetch(`${reopened.base}/api/team`, { headers: reopened.headers })).json();
  assert.equal(summary.verificationApproval.state, "pending");
});
