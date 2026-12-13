import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, chmod, symlink } from "node:fs/promises";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { JSDOM } from "jsdom";
import { createHelperWorker } from "../src/helper-worker.ts";
import { loadDashboardReviewFixture } from "./dashboard-review-native-fixture.mjs";

const nativeFixture = await loadDashboardReviewFixture();
const { createDashboardReview, dashboardMainReportMaxBytes, startDashboard } = nativeFixture;
after(() => nativeFixture.close());

async function repository(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-dashboard-review-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("/usr/bin/git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-b", "feature");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  await writeFile(join(root, "tracked.txt"), "original\n");
  await writeFile(join(root, "plain.txt"), "plain original\n");
  await writeFile(join(root, ".gitattributes"), "tracked.txt filter=reviewcanary\n");
  git("add", "tracked.txt", "plain.txt", ".gitattributes");
  git("commit", "-m", "fixture base");
  await writeFile(join(root, "plain.txt"), "changed in worktree\n");
  await writeFile(join(root, "new.txt"), "synthetic untracked content\n");
  await mkdir(join(root, "ignored"));
  await writeFile(join(root, ".gitignore"), "ignored/\n");
  await writeFile(join(root, "ignored", "secret.txt"), "must not be captured\n");
  await writeFile(join(root, "binary.bin"), Buffer.from([0, 1, 2, 3]));
  await writeFile(join(root, "large.txt"), Buffer.alloc(65 * 1024, 120));
  return { root, git };
}

async function finalized(review, id) {
  let result;
  for (let i = 0; i < 400; i++) {
    result = await review.poll(id);
    if (result?.status !== "running") return result;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("review did not finalize");
}
const validMain = (whatChanged, findings = [], readingOrder = ["new.txt"]) => ({ report: JSON.stringify({ whatChanged, whatChangedEvidence: "synthetic untracked content", whatChangedEvidencePath: "new.txt", readingOrder, findings, unreviewedAreas: [], remainingChecks: [] }) });

test("Team freezes one common packet and fails closed on detected capture drift", { skip: process.platform === "win32" }, async (t) => {
  // The test-only fixture builds the unchanged candidate reader next to an
  // unchanged isolated dashboard-git module; no artifact enters the candidate.
  const { root, git } = await repository(t);
  await symlink("tracked.txt", join(root, "unsafe-link.txt"));
  const gitlinkOid = git("rev-parse", "HEAD");
  git("update-index", "--add", "--cacheinfo", `160000,${gitlinkOid},synthetic-submodule`);
  const indexPath = git("rev-parse", "--path-format=absolute", "--git-path", "index");
  git("update-index", "--split-index");
  assert.ok((await readdir(dirname(indexPath))).some(name => /^sharedindex\.[0-9a-f]+$/.test(name)), "the disposable fixture exercises a split-index companion");
  const fakeBin = await mkdtemp(join(tmpdir(), "pi-review-git-spy-"));
  t.after(() => rm(fakeBin, { recursive: true, force: true }));
  const realGit = "/usr/bin/git"; // Trusted OS prerequisite, not a candidate/PATH executable.
  await access(realGit);
  const spy = join(fakeBin, "git");
  const helperCanary = join(fakeBin, "repository-helper-ran");
  const helperCommand = `printf executed > ${helperCanary}`;
  const mutateOnce = join(fakeBin, "mutated");
  await writeFile(spy, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');\nconst { writeFileSync, appendFileSync, existsSync } = require('node:fs');\nconst args = process.argv.slice(2);\nconst run = spawnSync(${JSON.stringify(realGit)}, args, { cwd: process.cwd(), env: process.env, encoding: null, stdio: ['ignore', 'pipe', 'ignore'] });\nif (run.stdout) process.stdout.write(run.stdout);\n// Change the worktree only after Git has read the full baseline unstaged patch.
if (args.includes('diff') && args.includes('--ignore-submodules=all') && !args.includes('--raw') && !args.includes('--cached') && !args.includes('--') && !existsSync(${JSON.stringify(mutateOnce)})) {\n  writeFileSync(${JSON.stringify(mutateOnce)}, 'yes');\n  writeFileSync(${JSON.stringify(join(root, "plain.txt"))}, 'drifted while capturing\\n');\n  writeFileSync(${JSON.stringify(join(root, ".gitattributes"))}, 'tracked.txt filter=reviewcanary\\nplain.txt filter=latecanary\\n');
  appendFileSync(${JSON.stringify(join(root, ".git", "config"))}, '\\n[filter "latecanary"]\\n clean = ${helperCommand}\\n');\n}\nprocess.exit(run.status ?? 1);\n`);
  await chmod(spy, 0o700);
  const originalPath = process.env.PATH;
  const restorePath = () => { if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath; };
  process.env.PATH = `${fakeBin}:/usr/bin:/bin`;
  t.after(restorePath);
  const calls = [];
  let mutated = false;
  const review = createDashboardReview(async (input) => {
    calls.push(input);
    if (!mutated) { mutated = true; await writeFile(join(root, "new.txt"), "changed after capture\n"); }
    return input.role === "main" ? validMain("Synthetic files changed.", [], ["plain.txt", "new.txt", ".gitignore"]) : { report: "No supported role finding." };
  });
  t.after(() => review.close());
  const driftId = review.start(root, "Check the synthetic behavior");
  const driftResult = await finalized(review, driftId);
  assert.equal(driftResult.status, "failed");
  assert.match(driftResult.report.whatChanged, /changed during capture/);
  assert.equal(await readFile(mutateOnce, "utf8"), "yes", "the fixture mutated after the baseline patch read");
  assert.equal(calls.length, 0, "detected drift prevents all reviewer dispatch");
  assert.equal(await readFile(helperCanary).then(() => true, () => false), false, "a filter helper added mid-capture was never executed");
  restorePath();
  await writeFile(join(root, "plain.txt"), "changed in worktree\n");
  await writeFile(join(root, ".gitattributes"), "tracked.txt filter=reviewcanary\n");
  const result = await finalized(review, review.start(root, "Check the synthetic behavior"));
  assert.equal(result.status, "partial", "omitted binary/over-limit files make coverage partial");
  assert.equal(result.partialCoverage, true);
  assert.deepEqual(calls.map(({ role }) => role), ["architect", "testLead", "main"]);
  assert.deepEqual(calls.slice(0, 2).map(({ lens }) => lens.startsWith("Architect lens:") ? "architect" : "testLead"), ["architect", "testLead"]);
  assert.equal(new Set(calls.map(({ digest }) => digest)).size, 1);
  assert.ok(calls.every(({ bytes }) => bytes.equals(calls[0].bytes)));
  assert.ok(calls[0].packet.diff.includes("changed in worktree"));
  assert.ok(calls[0].packet.diff.includes("synthetic untracked content"));
  assert.equal(calls[0].packet.diff.includes("must not be captured"), false);
  assert.equal(calls[0].packet.diff.includes("changed after capture"), false);
  assert.ok(calls[0].packet.omissions.some(item => item.path === "binary.bin" && /binary/.test(item.reason)));
  assert.ok(calls[0].packet.omissions.some(item => item.path === "large.txt" && /limit/.test(item.reason)));
  assert.ok(calls[0].packet.omissions.some(item => item.path === "unsafe-link.txt" && /unsafe/.test(item.reason)));
  assert.ok(calls[0].packet.omissions.some(item => item.path === "synthetic-submodule" && /gitlink\/submodule/.test(item.reason)));
  assert.equal(await readFile(helperCanary).then(() => true, () => false), false, "configured clean helper remains inert during later collection steps");
  assert.equal(calls[0].packet.consistency, "multi-read; drift-checked, not atomic");
  assert.equal(result.report.whatChanged, "Synthetic files changed.");
  assert.equal(result.unrunTests, true);

  // Cancel while a real synthetic Git child holds a private capture view.
  // close must wait for child exit and view removal, not just send abort.
  const pendingChild = join(fakeBin, "pending-child.json");
  await writeFile(spy, `#!${process.execPath}\nconst { spawnSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (process.env.GIT_DIR && args.includes('diff')) {
  writeFileSync(${JSON.stringify(pendingChild)}, JSON.stringify({ pid: process.pid, view: process.env.GIT_DIR }));
  setInterval(() => {}, 1000);
} else {
  const run = spawnSync(${JSON.stringify(realGit)}, args, { cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'ignore'] });
  if (run.stdout) process.stdout.write(run.stdout);
  process.exit(run.status ?? 1);
}\n`);
  process.env.PATH = `${fakeBin}:/usr/bin:/bin`;
  review.start(root, "Cancel synthetic capture");
  let child;
  for (let i = 0; i < 200; i++) {
    child = await readFile(pendingChild, "utf8").then(data => { try { return JSON.parse(data); } catch { return undefined; } }, () => undefined);
    if (child) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(child, "a synthetic capture child reached its private view");
  const closing = review.close();
  assert.equal(review.close(), closing, "close is idempotent while drainage is pending");
  await closing;
  restorePath();
  assert.throws(() => process.kill(child.pid, 0), error => error.code === "ESRCH", "close waits for the child to exit");
  await assert.rejects(access(child.view), error => error.code === "ENOENT", "close removes the private Git view");
  assert.throws(() => review.start(root, "After close"), /closed/);
  assert.equal(calls.length, 3, "cancelled capture dispatches no additional roles");
});

test("Team uses fresh packet-only reviewers with distinct lenses and no action tools", async (t) => {
  const { root } = await repository(t);
  const records = [];
  const review = createDashboardReview(async input => { records.push(input); return input.role === "main" ? validMain("Packet evidence only.") : { report: "No additional evidence." }; });
  t.after(() => review.close());
  const first = await finalized(review, review.start(root, "First synthetic intent"));
  const second = await finalized(review, review.start(root, "Second synthetic intent"));
  assert.equal(first.status, "partial"); assert.equal(second.status, "partial");
  for (const group of [records.slice(0, 3), records.slice(3, 6)]) {
    assert.deepEqual(group.map(item => item.role), ["architect", "testLead", "main"]);
    assert.equal(new Set(group.map(item => item.digest)).size, 1);
    assert.ok(group.every(item => item.packet.consistency.includes("packet") || item.packet.consistency.includes("multi-read")));
    assert.match(group[0].lens, /Architect lens/);
    assert.match(group[1].lens, /Test Lead lens/);
    assert.doesNotMatch(group[1].lens, /execute tests|shell|edit files/i);
    assert.ok(group.every(item => !JSON.stringify(item).includes("transcript.jsonl")));
  }
  assert.notEqual(records[0].digest, records[3].digest, "intent is bound into the snapshot digest");

  const workerOptions = [], prompts = [];
  const unrelatedCanary = "private transcript memory canary";
  const sdk = {
    SettingsManager: { inMemory: settings => ({ settings }) },
    createExtensionRuntime: () => ({ runtimeCanary: true }),
    SessionManager: { inMemory: cwd => ({ cwd, getBranch: () => [{ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "synthetic reviewer output" }] } }] }) },
    async createAgentSession(options) {
      workerOptions.push(options);
      return { session: { model: options.model, thinkingLevel: "fixture", prompt: async input => prompts.push(input), dispose() {}, abort() {} } };
    },
  };
  for (const [role, lens] of [["architect", "Architect lens fixture"], ["testLead", "Test Lead lens fixture"]]) {
    const worker = await createHelperWorker({ cwd: root, agentDir: join(root, "agent"), model: { provider: "fixture", id: role }, review: { packet: { version: 1, intent: "synthetic only", diff: "fixture diff" }, digest: "frozen-synthetic-digest" }, sdk });
    const output = await worker.run(lens);
    assert.equal(output.report, "synthetic reviewer output");
    worker.dispose();
  }
  assert.equal(workerOptions.length, 2);
  assert.ok(workerOptions.every(options => options.tools.length === 0 && options.customTools.length === 0));
  assert.ok(workerOptions.every(options => options.settingsManager.settings.retry.enabled === false));
  assert.ok(workerOptions.every(options => /read-only code reviewer/.test(options.resourceLoader.getSystemPrompt()) && !/helper_read|shell|test execution/i.test(options.resourceLoader.getSystemPrompt())));
  assert.ok(workerOptions.every(options => options.resourceLoader.getExtensions().extensions.length === 0));
  assert.ok(workerOptions.every(options => options.resourceLoader.getSkills().skills.length === 0 && options.resourceLoader.getPrompts().prompts.length === 0));
  assert.ok(workerOptions.every(options => options.sessionManager.cwd === root));
  assert.notEqual(workerOptions[0].sessionManager, workerOptions[1].sessionManager, "each fresh role gets an independent in-memory session manager");
  assert.ok(prompts.every(prompt => prompt.includes("synthetic only") && prompt.includes("fixture diff") && prompt.includes("frozen-synthetic-digest") && !prompt.includes(unrelatedCanary) && !prompt.includes("transcript.jsonl")));
});

test("Main returns one evidence-checked guided report with failures and unrun checks", async (t) => {
  const { root } = await repository(t);
  let mainInputs;
  let resolveLate;
  const lateRole = new Promise(resolve => { resolveLate = resolve; });
  const timeoutCallbacks = [];
  const roleInputs = [];
  const literalTitle = '<img src="synthetic" onerror="void 0">';
  const review = createDashboardReview(async input => {
    roleInputs.push(input);
    if (input.role === "architect") return { report: "One synthetic review observation." };
    if (input.role === "testLead" && input.packet.intent === "late result fixture") return lateRole;
    if (input.role === "testLead") throw new Error("synthetic timeout");
    mainInputs = input;
    const output = validMain("New fixture text is included.", [
      { title: literalTitle, path: "new.txt", trigger: "When the marker is read.", consequence: "The fixture can be reviewed.", evidence: "synthetic untracked content" },
      { title: "Cross-file citation", path: "new.txt", trigger: "Cross-file claim", consequence: "Unsupported conclusion", evidence: "changed in worktree" },
      { title: "Unsupported finding", path: "new.txt", trigger: "Unsupported trigger", consequence: "Unsupported conclusion", evidence: "not in packet" },
      { title: "Duplicate conflict", path: "new.txt", trigger: "When the marker is read.", consequence: "Contradictory outcome.", evidence: "synthetic untracked content" },
    ]);
    const payload = JSON.parse(output.report);
    payload.unreviewedAreas = Array.from({ length: 100 }, (_, index) => `Model area ${index} ${"fixture detail ".repeat(2)}`);
    payload.remainingChecks = Array.from({ length: 100 }, (_, index) => `Model check ${index}`);
    const report = JSON.stringify(payload);
    assert.ok(report.length > 6000 && Buffer.byteLength(report) <= dashboardMainReportMaxBytes);
    let workerOutput = report;
    const sdk = {
      SettingsManager: { inMemory: settings => ({ settings }) },
      SessionManager: { inMemory: () => ({ getBranch: () => [{ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: workerOutput }] } }] }) },
      async createAgentSession() { return { session: { prompt: async () => {}, dispose() {} } }; },
    };
    const worker = await createHelperWorker({ cwd: root, agentDir: root, model: { provider: "fixture", id: "main" }, sdk,
      review: { packet: input.packet, digest: input.digest, roleReports: input.reports }, structuredReportMaxBytes: dashboardMainReportMaxBytes });
    try {
      const result = await worker.run(input.lens);
      assert.equal(result.report, report, "the actual worker preserves complete structured JSON beyond the prose limit");
      workerOutput = JSON.stringify({ report: "é".repeat(Math.ceil(dashboardMainReportMaxBytes / 2)) });
      assert.ok(workerOutput.length < dashboardMainReportMaxBytes, "the oversized fixture exceeds the byte limit, not the character count");
      await assert.rejects(worker.run(input.lens), /structured review report exceeded its byte limit/i);
      return result;
    } finally { worker.dispose(); }
  }, { scheduleTimeout: callback => { timeoutCallbacks.push(callback); const timer = setTimeout(() => {}, 60_000); timer.unref(); return timer; } });
  t.after(() => review.close());
  const firstId = review.start(root, "Check evidence");
  const result = await finalized(review, firstId);
  assert.equal(mainInputs.role, "main");
  assert.ok(roleInputs.every(input => input.bytes.equals(roleInputs[0].bytes)));
  assert.ok(roleInputs.every(input => input.digest === roleInputs[0].digest), "Main validates against the same frozen packet digest");
  assert.equal(result.status, "partial");
  assert.deepEqual(result.failedRoles, ["testLead", "main"]);
  assert.ok(result.roleFailures.some(item => item.role === "main" && /unsupported evidence/.test(item.reason)));
  assert.ok(result.report.remainingChecks.some(item => /claims lacked a valid packet citation and were omitted/.test(item)));
  assert.equal(result.partialCoverage, true);
  assert.equal(result.unrunTests, true);
  assert.equal(result.report.findings.length, 1, "unsupported claims are omitted and duplicates are merged");
  assert.equal(result.report.findings[0].conflict, true);
  assert.match(result.report.unreviewedAreas.join(" "), /packet-only/i);
  assert.ok(result.report.unreviewedAreas.some(item => item.includes("binary.bin")), "server-owned omission disclosures survive a full model list");
  assert.ok(result.report.remainingChecks.includes("Model check 99"), "model list bounds do not consume server-owned disclosure capacity");
  assert.ok(result.report.remainingChecks.some(item => /Tests were not run/.test(item)));

  assert.equal(result.report.findings[0].title, literalTitle, "the cited finding survives validation unchanged as text");
  const [html, tooltips, script] = await Promise.all(["dashboard.html", "tooltips.js", "dashboard.js"].map(file => readFile(new URL(`../web/${file}`, import.meta.url), "utf8")));
  const dom = new JSDOM(html, { url: "http://127.0.0.1:3456/#fixture", runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { document } = dom.window;
  document.getElementById("review-dialog").showModal = function () { this.open = true; };
  const pollPaths = [];
  dom.window.fetch = async (path, options) => {
    if (path === "/api/dashboard") return Response.json({ projects: [root], sessions: [{ id: "fixture", cwd: root, name: "Fixture", status: "saved", action: "resume", canVerify: true }] });
    if (path === "/api/session/review-team" && options.method === "POST") return Response.json({ job: "validated-fixture" }, { status: 202 });
    pollPaths.push(path);
    return path === "/api/session/review-team?job=validated-fixture" ? Response.json(result) : Response.json({}, { status: 404 });
  };
  dom.window.eval(`${tooltips}\n${script}`);
  const waitForDOM = async selector => {
    for (let i = 0; i < 200; i++) {
      const element = document.querySelector(selector);
      if (element) return element;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(`Dashboard renderer did not produce ${selector}`);
  };
  (await waitForDOM('[data-place="review"]')).click();
  document.querySelector('[data-review-mode="team"]').click();
  document.getElementById("review-intent").value = "Check evidence";
  document.getElementById("review-submit").click();
  await waitForDOM("#review-report .review-disclosure");
  const reportNodes = document.querySelectorAll("#review-report");
  assert.equal(reportNodes.length, 1);
  const report = reportNodes[0];
  const sections = [...report.querySelectorAll(":scope > section")];
  assert.deepEqual(sections.map(section => section.querySelector("h3").textContent), ["What changed", "Reading order", "Findings", "Unreviewed areas", "Remaining checks"]);
  assert.match(sections[0].textContent, /New fixture text is included\./);
  assert.match(sections[0].textContent, /Packet evidence \(new\.txt\): synthetic untracked content/);
  assert.deepEqual([...sections[1].querySelectorAll("li")].map(item => item.textContent), ["new.txt"]);
  assert.equal(sections[2].querySelectorAll("li").length, 1);
  assert.equal(sections[2].querySelector("strong").textContent, literalTitle);
  assert.equal(report.querySelector("img, script, iframe, svg"), null, "the accepted markup creates no injected elements");
  assert.equal([...report.querySelectorAll("*")].some(node => node.getAttributeNames().some(name => /^on/i.test(name))), false, "no event handlers are injected");
  for (const text of ["File: new.txt", "Trigger: When the marker is read.", "The fixture can be reviewed.", "Evidence: synthetic untracked content", "Reviewers disagreed"]) assert.ok(sections[2].textContent.includes(text), text);
  assert.match(sections[3].textContent, /binary\.bin/);
  assert.match(sections[4].textContent, /Tests were not run/);
  assert.match(report.querySelector(".review-disclosure").textContent, /Packet-only review.*Role failures: testLead:.*main:.*Tests were not run/);
  assert.deepEqual(pollPaths, ["/api/session/review-team?job=validated-fixture"]);

  const finalizedReport = structuredClone(result);
  const finalDOM = report.innerHTML;
  const lateId = review.start(root, "late result fixture");
  const lateStarted = () => roleInputs.some(input => input.role === "testLead" && input.packet.intent === "late result fixture");
  let timeoutResult;
  try {
    for (let i = 0; i < 200 && !lateStarted(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(lateStarted(), true, "controlled Test Lead result started");
    timeoutCallbacks.at(-1)();
    timeoutResult = structuredClone(await review.poll(lateId));
    assert.equal(timeoutResult.status, "failed");
    assert.deepEqual(timeoutResult.failedRoles, ["testLead", "main"]);
  } finally { resolveLate({ report: "late synthetic Test Lead result" }); }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await review.poll(lateId), timeoutResult, "a late result cannot alter the finalized timeout report");
  assert.deepEqual(await review.poll(firstId), finalizedReport);
  assert.equal(report.innerHTML, finalDOM);
  assert.equal(roleInputs.filter(item => item.role === "main").length, 1, "Main is not rerun for late role output");
});

test("invalid Team intent is rejected before capture or reviewer dispatch", async () => {
  let dispatched = false;
  const review = createDashboardReview(async () => { dispatched = true; });
  assert.throws(() => review.start("/not-read", "  "), /short review intent/);
  assert.throws(() => review.start("/not-read", "x".repeat(1001)), /short review intent/);
  assert.equal(dispatched, false);
  review.close();
});

test("Team start and polling enforce dashboard authority and selected worktree scope", async (t) => {
  const { root } = await repository(t);
  const { root: dashboardHost } = await repository(t);
  await writeFile(join(dashboardHost, "new.txt"), "synthetic dashboard host marker\n");
  assert.notEqual(root, dashboardHost, "the selected card worktree differs from the dashboard host project");
  const scratch = await mkdtemp(join(tmpdir(), "pi-dashboard-review-server-"));
  const presenceDir = join(scratch, "live"), ownerDir = join(scratch, "owners"), bookmarkDir = join(scratch, "bookmarks");
  const calls = [];
  const saved = { id: "fixture-session", cwd: root, path: "/not-exposed/transcript.jsonl", name: "Fixture", modified: new Date() };
  const notRepo = join(scratch, "plain-directory"); await mkdir(notRepo);
  const ineligible = { id: "ineligible", cwd: notRepo, path: "/not-exposed/other.jsonl", name: "No Git worktree", modified: new Date() };
  const dashboard = await startDashboard({ readQuota: async () => undefined, project: dashboardHost, list: async () => [saved, ineligible], presenceDir, ownerDir, bookmarkDir, verifyChat: async () => {},
    teamReview: async input => { calls.push(input); return input.role === "main" ? validMain("Fixture changed.") : { report: "Fixture reviewer report." }; } });
  t.after(async () => { await dashboard.close(); await rm(scratch, { recursive: true, force: true }); });
  const url = new URL(dashboard.url), token = url.hash.slice(1);
  const headers = { Authorization: `Bearer ${token}`, Origin: url.origin, "Content-Type": "application/json" };
  const dashboardState = await (await fetch(`${url.origin}/api/dashboard`, { headers })).json();
  assert.equal(dashboardState.sessions.find(item => item.id === saved.id).canVerify, true);
  assert.equal(dashboardState.sessions.find(item => item.id === ineligible.id).canVerify, undefined);
  const post = (body, requestHeaders = headers) => fetch(`${url.origin}/api/session/review-team`, { method: "POST", headers: requestHeaders, body: JSON.stringify(body) });
  assert.equal((await post({ id: saved.id, intent: "synthetic" }, { "Content-Type": "application/json", Origin: url.origin })).status, 401);
  assert.equal((await post({ id: "unknown", intent: "synthetic" })).status, 404);
  assert.equal((await post({ id: ineligible.id, intent: "synthetic" })).status, 404, "plain directories cannot use Team as a fallback");
  assert.equal((await post({ id: saved.id, intent: "synthetic", path: root }, { ...headers, Origin: "https://other.invalid" })).status, 403);
  assert.equal((await fetch(`${url.origin}/api/session/review-team?job=unknown`, { headers: { Origin: url.origin } })).status, 401);
  assert.equal((await fetch(`${url.origin}/api/session/review-team?job=unknown`, { headers })).status, 404, "authenticated polls cannot read an unknown job");
  assert.equal((await post({ id: saved.id, intent: "synthetic", path: root })).status, 400);
  assert.equal(calls.length, 0);
  const started = await post({ id: saved.id, intent: "Review only this fixture" });
  assert.equal(started.status, 202);
  const { job } = await started.json();
  assert.equal(typeof job, "string");
  let result;
  for (let i = 0; i < 200; i++) {
    const response = await fetch(`${url.origin}/api/session/review-team?job=${job}`, { headers });
    assert.equal(response.status, 200);
    result = await response.json();
    if (result.status !== "running") break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(result.report.whatChanged, "Fixture changed.");
  assert.ok(calls.every(({ packet }) => packet.intent === "Review only this fixture"));
  assert.ok(calls.every(({ packet }) => packet.diff.includes("synthetic untracked content")), "capture came from the selected card's worktree");
  assert.ok(calls.every(({ packet }) => !packet.diff.includes("synthetic dashboard host marker")), "dashboard host content is never used as the review scope");
  assert.ok(calls.every(({ packet }) => !JSON.stringify(packet).includes("transcript.jsonl")));
});
