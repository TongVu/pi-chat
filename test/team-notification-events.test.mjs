import test from "node:test";
import assert from "node:assert/strict";
import { createBrowserTeamHarness } from "./team-browser-approval-harness.mjs";

const verificationRequest = (team, check) => {
  const state = team.snapshot();
  return {
    taskId: state.taskId,
    round: state.round,
    pause: state.verification.binding.pause,
    verify: { stage: "verify", candidateId: state.verification.binding.candidateId,
      tests: [{ id: check.id, ...check.selection }] },
  };
};

test("Teams notices identify only current user decision and recovery pauses", async (t) => {
  const h = await createBrowserTeamHarness(t, { pauseBackend: true });
  await h.start("Pause a backend task for a product decision", { activate: false, waitForVerification: false });
  const readNotice = async () => (await (await fetch(`${h.base}/api/response`, { headers: h.headers })).json()).teamNotice;
  const state = h.team().snapshot();
  const role = state.roles.find(({ id }) => id === "backend");
  assert.equal(await readNotice(), null, "ordinary progress or a generic/internal pause is not itself actionable for notification purposes");
  h.team().touch();
  assert.equal(await readNotice(), null, "unrelated team revisions do not make an ordinary pause actionable");
  assert.equal((await fetch(`${h.base}/api/response`)).status, 401);

  const registration = {
    taskId: state.taskId, round: state.round, role: "backend", pause: role.pause,
    requestDecision: { question: "Which supported approach should the team take?", choices: ["Use the simpler supported approach", "Use the more flexible supported approach"] },
  };
  await h.tools.get("pi_chat_team").execute("decision", registration, undefined, undefined, h.ctx);
  const first = await readNotice();
  assert.deepEqual(first, { kind: "action", key: `decision:${state.taskId}:${state.round}:backend:${role.pause}` });
  assert.deepEqual(await readNotice(), first, "repeat polls preserve the actionable pause key");
  h.team().touch();
  assert.deepEqual(await readNotice(), first, "unrelated status revisions preserve the actionable pause key");

  const answerParams = {
    taskId: state.taskId, round: state.round, role: "backend", pause: role.pause,
    text: "Use the simpler supported approach", userDecision: true,
  };
  h.branch.push({ type: "message", id: "decision-answer-aborted", message: { role: "user", content: answerParams.text } });
  await assert.rejects(() => h.tools.get("pi_chat_team").execute("answer-aborted", answerParams, AbortSignal.abort(), undefined, h.ctx), /paused stage is no longer current|no longer current/);
  assert.deepEqual(await readNotice(), first, "a rejected/aborted resume leaves its registered decision actionable");

  h.branch.push({ type: "message", id: "decision-answer-accepted", message: { role: "user", content: answerParams.text } });
  await h.tools.get("pi_chat_team").execute("answer", answerParams, undefined, undefined, h.ctx);
  assert.equal(await readNotice(), null, "an accepted decision is consumed after the pause resumes");

  const next = h.team().snapshot();
  const nextRole = next.roles.find(({ id }) => id === "backend");
  await h.tools.get("pi_chat_team").execute("decision-again", {
    taskId: next.taskId, round: next.round, role: "backend", pause: nextRole.pause,
    requestDecision: { question: "Which supported approach should the team take now?", choices: ["Use the simpler supported approach", "Use the more flexible supported approach"] },
  }, undefined, undefined, h.ctx);
  const second = await readNotice();
  assert.equal(second.kind, "action");
  assert.notEqual(second.key, first.key, "a distinct actionable pause receives a distinct key");

  const recovery = await createBrowserTeamHarness(t, { unacknowledgedBackend: true });
  await recovery.start("Keep the unfinished task quarantined after an unacknowledged cancellation", {
    activate: false, waitForVerification: false, waitForBackendPrompt: true,
  });
  await recovery.advanceClock(10 * 60_000);
  await recovery.advanceClock(60_000);
  const recovering = recovery.team().snapshot();
  assert.equal(recovering.cancellationUnacknowledged, true);
  assert.equal(recovering.phase, "active");
  assert.match(recovering.roles.find(({ id }) => id === "backend").report, /workspace was retained and will not be resumed/);
  const recoveryRead = async () => (await (await fetch(`${recovery.base}/api/response`, { headers: recovery.headers })).json()).teamNotice;
  const recoveryNotice = await recoveryRead();
  assert.deepEqual(recoveryNotice, { kind: "action", key: `recovery:${recovering.taskId}:${recovering.round}:backend:${recovering.roles.find(({ id }) => id === "backend").pause}` });
  recovery.team().touch();
  assert.deepEqual(await recoveryRead(), recoveryNotice, "recovery action identity is stable across unrelated revisions");
});

test("Teams notices follow the current pending browser approval", async (t) => {
  const h = await createBrowserTeamHarness(t);
  await h.start("Stage a bound browser approval");
  const readNotice = async () => (await (await fetch(`${h.base}/api/response`, { headers: h.headers })).json()).teamNotice;
  assert.equal(await readNotice(), null, "awaiting verification alone does not produce an action notice");
  const approvalState = h.team().snapshot();
  await h.tools.get("pi_chat_team").execute("verify", verificationRequest(h.team(), h.check), undefined, undefined, h.ctx);
  const approval = (await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json()).verificationApproval;
  const expected = { kind: "action", key: `approval:${approval.requestId}` };
  assert.deepEqual(await readNotice(), expected);
  assert.deepEqual(await readNotice(), expected, "poll revisions do not change the request key");
  assert.equal((await fetch(`${h.base}/api/team/verification-approval?requestId=${approval.requestId}`, { headers: h.headers })).status, 200);
  assert.deepEqual(await readNotice(), expected, "reading a pending packet does not invalidate its current gate");

  h.team().verificationApproval.invalidate();
  assert.equal(await readNotice(), null, "a stale request whose gate was invalidated cannot notify");
  const staleSummary = await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json();
  assert.equal(staleSummary.verificationApproval.state, "stale");
  await h.tools.get("pi_chat_team").execute("reissue", {
    taskId: approvalState.taskId, round: approvalState.round, pause: approvalState.verification.binding.pause,
    verify: { stage: "verify", candidateId: approvalState.verification.binding.candidateId, reissue: true },
  }, undefined, undefined, h.ctx);
  const reissuedState = h.team().snapshot();
  assert.notEqual(reissuedState.verification.binding.pause, approvalState.verification.binding.pause);
  assert.equal(await readNotice(), null, "a reissued gate without a pending browser request is not actionable");
  h.activateVerification();
  await h.tools.get("pi_chat_team").execute("verify-again", verificationRequest(h.team(), h.check), undefined, undefined, h.ctx);
  const nextApproval = (await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json()).verificationApproval;
  assert.equal(nextApproval.state, "pending");
  assert.notEqual(nextApproval.requestId, approval.requestId, "reissued gate creates a distinct bound approval request");
  const nextNotice = { kind: "action", key: `approval:${nextApproval.requestId}` };
  assert.deepEqual(await readNotice(), nextNotice);
  assert.notDeepEqual(nextNotice, expected);
  const declined = await fetch(`${h.base}/api/team/verification-approval`, {
    method: "POST", headers: h.headers, body: JSON.stringify({ requestId: nextApproval.requestId, decision: "decline" }),
  });
  assert.equal(declined.status, 200);
  assert.equal(await readNotice(), null, "declined approvals and receipts are no longer actionable");
  assert.equal(approvalState.verification.status, "awaiting");
});

test("the live chat listener serves the Teams notification module", async (t) => {
  const h = await createBrowserTeamHarness(t);
  const response = await fetch(`${h.base}/chat/team-notifications.js`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /javascript/);
  assert.match(await response.text(), /requestPermission|Notification/);
});

test("Teams poll exposes only a minimal notice for a reviewable verified result", async (t) => {
  const h = await createBrowserTeamHarness(t, { reviewableNoApply: true });
  await h.start("Keep PRIVATE_BRIEF_TEXT out of notification metadata");
  const getResponse = async (headers = h.headers, path = "/api/response") => fetch(`${h.base}${path}`, { headers }).then((response) => response);

  assert.equal((await getResponse()).status, 200);
  const unauthenticated = await getResponse({ Origin: new URL(h.base).origin });
  assert.equal(unauthenticated.status, 401);
  const pending = await (await getResponse()).json();
  assert.equal(pending.teamNotice, null, "awaiting verification without browser approval is not actionable");

  const state = h.team().snapshot();
  await h.tools.get("pi_chat_team").execute("verify", verificationRequest(h.team(), h.check), undefined, undefined, h.ctx);
  const approval = (await (await fetch(`${h.base}/api/team`, { headers: h.headers })).json()).verificationApproval;
  assert.equal(approval.state, "pending");
  assert.equal((await (await getResponse()).json()).teamNotice.kind, "action");
  assert.equal((await fetch(`${h.base}/api/team/verification-approval?requestId=${approval.requestId}`, { headers: h.headers })).status, 200);
  assert.equal((await (await getResponse()).json()).teamNotice.key, `approval:${approval.requestId}`);

  const decision = await fetch(`${h.base}/api/team/verification-approval`, {
    method: "POST", headers: h.headers, body: JSON.stringify({ requestId: approval.requestId, decision: "approve" }),
  });
  assert.equal(decision.status, 200);
  assert.equal((await (await getResponse()).json()).teamNotice, null, "an approved request is no longer pending and does not produce a repeated action notice");
  for (let i = 0; i < 500 && h.team().snapshot().phase !== "done"; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(h.team().snapshot().verification.status, "verified");
  const resultResponse = await getResponse();
  assert.equal(resultResponse.status, 200);
  const fullResult = await resultResponse.json();
  const result = fullResult.teamNotice;
  assert.equal(result.kind, "result");
  assert.equal(h.team().snapshot().applyToken, undefined, "the verified result remains reviewable even when Apply is unavailable");
  const incrementalResponse = await getResponse(h.headers, `/api/response?after=${encodeURIComponent(fullResult.cursor)}`);
  assert.equal(incrementalResponse.status, 200);
  assert.deepEqual((await incrementalResponse.json()).teamNotice, result, "incremental polls expose the same eligible notice");
  assert.match(result.key, /^result:/);
  assert.deepEqual((await (await getResponse()).json()).teamNotice, result, "polling and approval receipt updates preserve the result key");
  assert.deepEqual(Object.keys(result).sort(), ["key", "kind"]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_BRIEF_TEXT|Fixture completed|candidate|workspace/i);
  assert.equal((await fetch(`${h.base}/api/response`)).status, 401);
  h.team().touch();
  assert.deepEqual((await (await getResponse()).json()).teamNotice, result, "unrelated revisions and receipt updates preserve the result key");
  await assert.rejects(() => h.team().finish("apply", h.repo, () => true), /complete checked patch/);
  assert.deepEqual((await (await getResponse()).json()).teamNotice, result, "an unavailable Apply action does not create a new result key");
  await h.team().finish("discard", h.repo, () => true);
  assert.equal((await (await getResponse()).json()).teamNotice, null, "Discard/Stop removes the reviewable result notice");
  assert.equal(state.verification.status, "awaiting");

  const applied = await createBrowserTeamHarness(t, { gitFixture: true });
  await applied.start("Apply only after verified review and keep the notice out of lifecycle updates");
  await applied.tools.get("pi_chat_team").execute("verify", verificationRequest(applied.team(), applied.check), undefined, undefined, applied.ctx);
  const applyApproval = (await (await fetch(`${applied.base}/api/team`, { headers: applied.headers })).json()).verificationApproval;
  const applyDecision = await fetch(`${applied.base}/api/team/verification-approval`, {
    method: "POST", headers: applied.headers, body: JSON.stringify({ requestId: applyApproval.requestId, decision: "approve" }),
  });
  assert.equal(applyDecision.status, 200);
  for (let i = 0; i < 500 && applied.team().snapshot().phase !== "done"; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(applied.team().snapshot().phase, "done");
  const beforeApply = (await (await fetch(`${applied.base}/api/response`, { headers: applied.headers })).json()).teamNotice;
  assert.equal(beforeApply.kind, "result");
  assert.equal(typeof applied.team().snapshot().applyToken, "string");
  await applied.team().finish("apply", applied.repo, () => true);
  assert.equal((await (await fetch(`${applied.base}/api/response`, { headers: applied.headers })).json()).teamNotice, null,
    "successful Apply stops the result notice rather than creating a lifecycle alert");
});
