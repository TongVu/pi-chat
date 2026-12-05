import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { mountHelpers } from "../web/chat/helpers.js";
import { mountAgentTeam } from "../web/chat/team.js";

const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");

test("One loopback preview serves helper progress and Markdown in both agent UIs", async (t) => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const preload = [];
  if (process.env.PI_CHAT_VERIFICATION_CANDIDATE === await realpath(root)) {
    const loader = process.execArgv.find((arg, i, args) => args[i - 1] === "--import" && isAbsolute(arg) && basename(arg) === "team-check-loader.mjs");
    assert.ok(loader, "The approved runner's host dependency loader must be forwarded to the preview child");
    preload.push("--import", loader);
  }
  const child = spawn(process.execPath, [...preload, fileURLToPath(new URL("./preview-combined.mjs", import.meta.url))], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let ended = false;
  const closed = new Promise((resolve) => child.once("close", () => { ended = true; resolve(); }));
  t.after(async () => {
    if (!ended) {
      child.kill("SIGTERM");
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      if (!ended) child.kill("SIGKILL");
    }
    await closed;
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
  child.stdout.on("data", (text) => { stdout += text; });
  child.stderr.on("data", (text) => { stderr += text; });
  let serverUrl;
  for (let i = 0; i < 100 && !serverUrl; i++) {
    serverUrl = stdout.split(/\r?\n/).find((line) => /^http:\/\/127\.0\.0\.1:\d+\//.test(line));
    if (!serverUrl) await new Promise((resolve) => setTimeout(resolve, 20));
    if (child.exitCode !== null) break;
  }
  assert.ok(serverUrl, `preview did not report a loopback URL: ${stderr}`);
  const url = new URL(serverUrl), origin = url.origin, token = url.hash.slice(1);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /id="team-panel"/);
  for (const asset of ["/chat/helpers.js", "/chat/team.js", "/chat/helpers.css", "/chat/team.css"]) {
    assert.equal((await fetch(origin + asset)).status, 200, asset);
  }
  assert.equal((await fetch(origin + "/api/helpers")).status, 401, "protected helper data still needs the preview token");
  assert.equal((await fetch(origin + "/api/team")).status, 401, "protected Teams data still needs the preview token");

  const headers = { Authorization: `Bearer ${token}`, Origin: origin };
  const api = async (path, body) => {
    const response = await fetch(new URL(path, origin), { method: body ? "POST" : "GET", headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error ?? `HTTP ${response.status}`), { status: response.status });
    return data;
  };
  let helperSnapshot;
  for (let i = 0; i < 100; i++) {
    helperSnapshot = await api("/api/helpers");
    if (helperSnapshot.cards.scout.status === "done") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(helperSnapshot.cards.scout.status, "done", "meaningful worker progress crossed the 250ms fixture idle boundary");
  assert.match(helperSnapshot.cards.scout.findingMarkdown.html, /<h2>Offline Scout finding<\/h2>/);
  assert.equal(helperSnapshot.cards.scout.finding.includes("javascript:"), true, "raw finding remains unchanged");

  const dom = new JSDOM(html, { url: serverUrl });
  t.after(() => dom.window.close());
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new dom.window.Event("close")); };
  const helpersUi = mountHelpers(dom.window, { api });
  await helpersUi.refresh(true);
  const scout = [...dom.window.document.querySelectorAll(".helper-card")].find((button) => button.querySelector("strong")?.textContent === "Scout");
  scout.click();
  const helperReport = dom.window.document.querySelector("#helper-run-details .helper-text.team-markdown");
  assert.ok(helperReport.querySelector("h2"));
  assert.ok(helperReport.querySelector("pre code"));
  assert.equal(helperReport.querySelectorAll("a").length, 1);
  assert.equal(helperReport.querySelector("img, [onerror]"), null);
  dom.window.document.getElementById("helper-dialog").close();

  const teamUi = mountAgentTeam(dom.window, { api, onViewChange() {} });
  await teamUi.refresh(true);
  teamUi.showHelpers();
  dom.window.document.getElementById("team-view-toggle").click();
  const role = dom.window.document.querySelector('#team-roles [data-role="frontend"]');
  assert.ok(role, "Teams fixture role is available in the same page");
  role.click();
  const transcript = dom.window.document.getElementById("team-transcript");
  for (let i = 0; i < 100 && !transcript.querySelector("h2"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(transcript.querySelector("h2"), "mounted role transcript arrives before inspection");
  assert.equal(transcript.querySelectorAll("a").length, 1);
  assert.equal(transcript.querySelector("img, [onerror]"), null);
  assert.match(transcript.textContent, /Offline Frontend agent/);
});
