import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpath } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { startChatPage } from "../web/app.js";

async function waitFor(check) {
  for (let i = 0; i < 300; i++) {
    const value = await check();
    if (value) return value;
    await delay(15);
  }
  assert.fail("Timed out waiting for the fictional preview");
}

function client(url) {
  const absolute = new URL(url);
  return async (path, body) => {
    const response = await fetch(new URL(path, absolute), {
      method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Authorization: `Bearer ${absolute.hash.slice(1)}`, Origin: absolute.origin, "Content-Type": "application/json" },
    });
    assert.equal(response.status, 200, path);
    return response.json();
  };
}

test("Loopback preview demonstrates the fictional handoff and separate Dashboard", { timeout: 20_000 }, async (t) => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const preload = [];
  if (process.env.PI_CHAT_VERIFICATION_CANDIDATE === await realpath(root)) {
    const loader = process.execArgv.find((arg, index, args) => args[index - 1] === "--import" && isAbsolute(arg) && basename(arg) === "team-check-loader.mjs");
    assert.ok(loader, "Forward the approved host dependency loader to the preview");
    preload.push("--import", loader);
  }
  const child = spawn(process.execPath, [...preload, fileURLToPath(new URL("./preview-related-chats.mjs", import.meta.url))], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "close");
  t.after(async () => {
    child.kill("SIGTERM");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    try { await exited; } finally { clearTimeout(timeout); }
  });
  const links = new Map();
  const logs = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    logs.push(line);
    const match = /^(SOURCE|DESTINATION|DASHBOARD) (http:\/\/127\.0\.0\.1:\d+\/\S+)$/.exec(line);
    if (match) links.set(match[1], match[2]);
  });
  createInterface({ input: child.stderr }).on("line", (line) => logs.push(line));
  const url = await waitFor(() => {
    assert.equal(child.exitCode, null, logs.join("\n"));
    return links.get("SOURCE");
  });
  for (const path of [url, "/app.js", "/chat/page.js", "/chat/explorer.js", "/style.css"]) {
    const reply = await fetch(new URL(path, url));
    assert.equal(reply.status, 200, path);
    assert.ok((await reply.text()).length > 0, path);
  }
  const source = client(url);
  const sourceView = await source("/api/related-chats");
  assert.equal(sourceView.current.status, "ready");
  assert.equal(sourceView.current.teamStatus, "blocked");
  assert.deepEqual(sourceView.continuedIn, []);
  const id = sourceView.liveId;
  const context = await source(`/api/continuation?id=${id}`);
  const attemptId = randomUUID();
  const text = "Fictional preview: violet compass\n\n";
  assert.equal((await source("/api/continuation", { id, attemptId, action: "start", text, ...context })).state, "pending");
  const destinationUrl = await waitFor(() => links.get("DESTINATION"));
  const destination = client(destinationUrl);
  const bootstrap = await destination("/api/response");
  assert.deepEqual(bootstrap.messages, []);
  assert.equal(bootstrap.continuationDraft, true);
  const base = new URL(destinationUrl);
  const html = await (await fetch(destinationUrl)).text();
  const { window } = new JSDOM(html, { url: destinationUrl, runScripts: "outside-only" });
  t.after(() => window.close());
  const sent = [];
  window.fetch = (path, options = {}) => {
    if (path === "/api/chat" || path.startsWith("/api/team")) sent.push(path);
    return fetch(new URL(path, base), { ...options, headers: { ...options.headers, Origin: base.origin } });
  };
  await startChatPage(window, { loadNotes: async () => undefined });
  const input = window.document.getElementById("chat-input");
  const committed = await waitFor(async () => {
    const result = await source("/api/continuation", { action: "status", id, attemptId });
    return result.state === "complete" && result;
  });
  assert.equal(input.value, text);
  assert.equal(input.readOnly, false);
  input.value += "(edited)";
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.equal(input.value, `${text}(edited)`);
  assert.deepEqual((await destination("/api/response")).messages, []);
  assert.deepEqual(sent, []);
  assert.deepEqual((await source("/api/related-chats")).continuedIn.map((s) => s.id), [committed.destinationId]);
  assert.deepEqual((await destination("/api/related-chats")).continuedFrom.map((s) => s.id), [id]);
  await source("/api/dashboard/open", {});
  const dashboardUrl = await waitFor(() => links.get("DASHBOARD"));
  assert.notEqual(new URL(dashboardUrl).origin, new URL(url).origin);
  const dashboard = await client(dashboardUrl)("/api/dashboard");
  assert.equal(dashboard.sessions.find((s) => s.id === id).teamStatus, "blocked");
  assert.ok(dashboard.sessions.some((s) => s.name.endsWith("Unrelated")));
  assert.doesNotMatch(logs.join("\n"), /Fictional preview: violet compass/);
});
