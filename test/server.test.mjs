import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createChatPresence, listLiveChats } from "../src/chat-presence.ts";
import { createChatNoteStore } from "../src/chat-notes.ts";
import { startChatServer } from "../src/server.ts";

function keepStreamOpen(response) {
  const reader = response.body.getReader();
  void (async () => { try { while (!(await reader.read()).done) {} } catch {} })();
  return reader;
}

async function fixture(t, options = {}) {
  const sent = [];
  const defaultBranch = [{ id: "message-1", type: "message", message: { role: "assistant", content: "A reactor module" } }];
  const chat = {
    getBranch: () => defaultBranch,
    isIdle: () => true,
    onSend: async (prompt) => sent.push(prompt),
    ...options.chat,
  };
  const server = await startChatServer({ ...options, chat });
  t.after(server.close);
  const url = new URL(server.url);
  const base = url.origin;
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: base, "Content-Type": "application/json" };
  const body = { requestId: "00000000-0000-4000-8000-000000000001", annotations: [{ responseId: "message-1", start: 2, end: 9, quote: "reactor", comment: "What is this?" }] };
  const post = (value = body, extra = {}) => fetch(`${base}/api/chat`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(value) });
  const legacyPost = (value = body, extra = {}) => fetch(`${base}/api/annotations`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(value) });
  return { base, headers, body, post, legacyPost, sent, server };
}

test("live Teams polling works without desktop notification data or assets", async (t) => {
  const pollState = { revision: 7, active: true };
  const approval = { requestId: "review-1", state: "pending" };
  const snapshot = { revision: 7, roles: [], messages: [] };
  const team = {
    snapshot: () => snapshot, pollState, close() {},
    verificationApproval: { snapshot: () => approval },
  };
  const one = await fixture(t, { chat: { team, getSessionId: () => "session-one", teamDelegation: { get: () => true } } });
  const two = await fixture(t, { chat: { team, getSessionId: () => "session-two" } });
  const get = (path, headers = one.headers) => fetch(`${one.base}${path}`, { headers });
  const settings = { autoDelegate: true, verificationApproval: approval };
  assert.deepEqual(await (await get("/api/team")).json(), { ...snapshot, ...settings });
  assert.deepEqual(await (await get("/api/team?revision=7")).json(), { revision: 7, ...settings });
  const initial = await (await get("/api/response")).json();
  const incremental = await (await get(`/api/response?after=${initial.cursor}`)).json();
  assert.equal(initial.cursor, "message-1");
  assert.equal(initial.messages.length, 1);
  assert.deepEqual(incremental.messages, []);
  for (const response of [initial, incremental]) {
    assert.equal(response.team, true);
    assert.deepEqual(response.teamPolling, pollState);
    assert.ok(!Object.hasOwn(response, "teamNotice"));
  }
  assert.equal((await get("/chat/team-notifications.js")).status, 404);
  assert.equal((await get("/api/team", { ...one.headers, Authorization: two.headers.Authorization })).status, 401, "a sibling chat bearer cannot read this Team");
});

test("loopback app requires token for response, serves safe static assets", async (t) => {
  const f = await fixture(t);
  assert.match(f.base, /^http:\/\/127\.0\.0\.1:\d+$/);
  const page = await fetch(f.base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(page.headers.get("content-security-policy"), /img-src 'self' data: blob:/);
  assert.equal(page.headers.get("cache-control"), "no-store");
  const html = await page.text();
  assert.doesNotMatch(html, /A reactor module/);
  assert.match(html, /id="app-favicon" rel="icon" href="\/favicon\.ico"/);
  const icon = await fetch(`${f.base}/favicon.ico`);
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get("content-type"), "image/x-icon");
  assert.equal(Buffer.from(await icon.arrayBuffer()).readUInt32LE(0), 0x00010000);
  assert.equal((await fetch(`${f.base}/api/response`)).status, 401);
  const authorized = await fetch(`${f.base}/api/response`, { headers: f.headers });
  assert.equal((await authorized.json()).mode, "chat");
  assert.doesNotMatch(html, /\/tooltips\.(css|js)/);
  assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
  for (const [path, marker] of [["/app.js", /function createTooltips/], ["/style.css", /\.message-preview\s*\{/]]) {
    const asset = await fetch(f.base + path);
    assert.equal(asset.status, 200);
    assert.match(await asset.text(), marker);
  }
  const modules = await readdir(new URL("../web/chat/", import.meta.url));
  for (const path of modules.filter((file) => file.endsWith(".js"))) {
    const module = await fetch(`${f.base}/chat/${path}`);
    assert.equal(module.status, 200, path);
    assert.match(module.headers.get("content-type"), /^text\/javascript\b/);
  }
  for (const [path, marker] of [
    ["turndown/lib/turndown.browser.es.js", /export .*TurndownService/],
    ["turndown-plugin-gfm/lib/turndown-plugin-gfm.es.js", /export .*tables/],
  ]) {
    const module = await fetch(`${f.base}/node_modules/${path}`);
    assert.equal(module.status, 200);
    assert.match(module.headers.get("content-type"), /^text\/javascript\b/);
    assert.match(await module.text(), marker);
  }
  assert.equal((await fetch(`${f.base}/node_modules/turndown/package.json`, { headers: f.headers })).status, 404);
  assert.equal((await fetch(f.base + "/logo.png")).headers.get("content-type"), "image/png");
  assert.equal((await fetch(`${f.base}/not-a-file`, { headers: f.headers })).status, 404);
});

test("authenticated helper and Teams snapshots project safe Markdown without changing raw prose", async (t) => {
  const prose = "## Report\n\n- item\n\n```js\nconst x = 1;\n```\n\n[ok](https://example.com) [bad](javascript:alert(1)) <img src=x onerror=alert(1)>";
  const packet = { requestId: "review-A", architectReasoning: prose, testLeadRationale: prose };
  const helperSnapshot = { revision: 3, cards: { scout: { finding: prose } } };
  const teamSnapshot = { revision: 7, roles: [{ id: "scout", report: prose }], messages: [{ who: "Agent", text: prose }, { who: "User", text: prose }] };
  const f = await fixture(t, { chat: {
    helpers: { snapshot: () => structuredClone(helperSnapshot) },
    team: { snapshot: () => structuredClone(teamSnapshot), close() {}, verificationApproval: {
      packet: async (id) => id === packet.requestId ? structuredClone(packet) : undefined,
      snapshot: () => ({ requestId: packet.requestId, state: "pending" }),
    } },
  } });
  assert.equal((await fetch(`${f.base}/api/helpers`)).status, 401);
  const helpers = await (await fetch(`${f.base}/api/helpers`, { headers: f.headers })).json();
  assert.equal(helpers.cards.scout.finding, prose);
  assert.match(helpers.cards.scout.findingMarkdown.html, /<h2>Report<\/h2>/);
  assert.doesNotMatch(helpers.cards.scout.findingMarkdown.html, /javascript:|<img/);
  const teams = await (await fetch(`${f.base}/api/team?role=scout`, { headers: f.headers })).json();
  assert.equal(teams.messages[0].text, prose);
  assert.equal(typeof teams.messages[0].markdown.text, "string");
  assert.match(teams.messages[0].markdown.html, /<h2>Report<\/h2>/);
  assert.equal(teams.messages[1].markdown, undefined, "non-Agent transcript remains unprojected");
  assert.equal(teams.roles[0].report, prose);
  assert.ok(teams.roles[0].reportMarkdown);
  const approval = await (await fetch(`${f.base}/api/team/verification-approval?requestId=review-A`, { headers: f.headers })).json();
  assert.equal(approval.architectReasoning, prose);
  assert.ok(approval.architectReasoningMarkdown);
  assert.ok(approval.testLeadRationaleMarkdown);
});

test("authenticated live response advertises helper revisions without fetching helper details", async (t) => {
  let revision = 0;
  const f = await fixture(t, { chat: { helpers: { get revision() { return revision; } } } });
  const read = async () => (await (await fetch(`${f.base}/api/response`, { headers: f.headers })).json()).helpersRevision;
  assert.equal(await read(), 0, "zero is a valid initial helper revision");
  revision = 7;
  assert.equal(await read(), 7);
  const withoutHelpers = await fixture(t);
  const response = await (await fetch(`${withoutHelpers.base}/api/response`, { headers: withoutHelpers.headers })).json();
  assert.equal(Object.hasOwn(response, "helpersRevision"), false);
});

test("chat annotation sends validate quotes and acknowledge unchanged retries only once", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.post({ ...f.body, annotations: [{ ...f.body.annotations[0], quote: "forged" }] })).status, 400);
  assert.equal(f.sent.length, 0);
  assert.equal((await f.post()).status, 200);
  assert.equal((await f.post()).status, 200);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0], /> reactor\n\nWhat is this\?/);
  assert.equal((await f.post({ ...f.body, annotations: [{ ...f.body.annotations[0], comment: "Different" }] })).status, 409);
});

test("rendered quotes validate against server-owned visible text, not raw Markdown", async (t) => {
  const f = await fixture(t, { chat: { getBranch: () => [{ id: "rendered-1", type: "message", message: { role: "assistant", content: "**Bold** and [docs](https://example.com) &amp; `code`." } }] } });
  const res = await fetch(`${f.base}/api/response`, { headers: f.headers });
  const { messages } = await res.json();
  const response = messages[0];
  assert.match(response.html, /<strong>Bold<\/strong>/);
  assert.match(response.text, /^Bold and docs & code\./);
  const quote = "Bold and docs & code";
  assert.equal((await f.post({ ...f.body, requestId: "00000000-0000-4000-8000-000000000002", annotations: [{ responseId: "rendered-1", start: 0, end: quote.length, quote, comment: "Why?" }] })).status, 200);
  assert.match(f.sent[0], /> Bold and docs & code\n\nWhy\?/);
  assert.equal((await f.post({ ...f.body, requestId: "00000000-0000-4000-8000-000000000003", annotations: [{ responseId: "rendered-1", start: 0, end: 8, quote: "**Bold**", comment: "Wrong basis" }] })).status, 400);
});

test("rejects cross-origin requests, invalid Host, missing origin and invalid token", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.post(f.body, { Origin: "https://evil.example" })).status, 403);
  // fetch may normalize/ignore Host overrides; use a raw HTTP request for rebinding coverage.
  const invalidHostStatus = await new Promise((resolve, reject) => {
    const req = request(f.base, { headers: { Host: "evil.example" } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(invalidHostStatus, 403);
  assert.equal((await f.post(f.body, { Authorization: "Bearer wrong" })).status, 401);
  assert.equal((await f.post(f.body, { Origin: "" })).status, 403);
  assert.equal((await f.post(f.body, { "Content-Type": "text/plain" })).status, 403);
  assert.equal(f.sent.length, 0);
});

test("session/branch invalidation prevents transcript reads, chat writes, and Team reads", async (t) => {
  let current = true;
  const f = await fixture(t, { isCurrent: () => current, chat: {
    team: { snapshot: () => ({ revision: 0, roles: [], messages: [] }), close() {} }, getSessionId: () => "expiring-session",
  } });
  const team = await fetch(`${f.base}/api/team`, { headers: f.headers });
  assert.equal(team.status, 200);
  assert.equal((await team.json()).revision, 0);
  current = false;
  assert.equal((await f.post()).status, 410);
  assert.equal((await fetch(`${f.base}/api/response`, { headers: f.headers })).status, 410);
  assert.equal((await fetch(`${f.base}/api/team`, { headers: f.headers })).status, 410, "expired chat cannot obtain another bootstrap");
  assert.equal(f.sent.length, 0);
});

test("busy Pi refuses annotation sends without consuming them", async (t) => {
  let busy = true;
  const f = await fixture(t, { chat: { isIdle: () => !busy } });
  assert.equal((await f.post()).status, 409);
  assert.equal(f.sent.length, 0);
  busy = false;
  assert.equal((await f.post()).status, 200);
  assert.equal(f.sent.length, 1);
});

test("compaction requires the current authenticated chat and excludes concurrent sends and compactions", async (t) => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let current = true;
  let idle = false;
  let calls = 0;
  const usage = { tokens: 1200, contextWindow: 8000, percent: 15 };
  const user = { id: "user-1", type: "message", message: { role: "user", content: "Earlier question" } };
  const f = await fixture(t, { isCurrent: () => current, chat: {
    getBranch: () => [user],
    getContextUsage: () => usage,
    isIdle: () => idle,
    onCompact: async () => { calls++; started.resolve(); await finish.promise; },
  } });
  const state = async () => (await fetch(`${f.base}/api/response`, { headers: f.headers })).json();
  const compact = (body = {}, extra = {}) => fetch(`${f.base}/api/session/compact`, {
    method: "POST", headers: { ...f.headers, ...extra }, body: JSON.stringify(body),
  });
  assert.deepEqual((await state()).contextUsage, usage);
  assert.equal((await state()).canCompact, true);
  assert.equal((await compact({}, { Authorization: "" })).status, 401);
  assert.equal((await compact({}, { Origin: "" })).status, 403);
  assert.equal((await compact({ id: "another-chat" })).status, 400);
  assert.equal((await compact()).status, 409);
  assert.equal(calls, 0);
  idle = true;
  const request = compact();
  await started.promise;
  assert.equal((await state()).busy, true);
  assert.equal((await compact()).status, 409);
  assert.equal((await f.post({ requestId: f.body.requestId, text: "Try sending" })).status, 409);
  finish.resolve();
  assert.equal((await request).status, 200);
  assert.equal((await state()).busy, false);
  current = false;
  assert.equal((await compact()).status, 410);
  assert.equal(calls, 1);
});

test("chat note API persists per session across servers and flushes on disconnect", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-chat-notes-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const noteStore = createChatNoteStore(directory);
  const chat = () => ({
    noteStore,
    getSessionId: () => "persisted-session",
    getBranch: () => [],
    isIdle: () => true,
    onSend: async () => {},
  });
  const first = await fixture(t, { chat: chat() });
  const getNote = (server) => fetch(`${server.base}/api/note`, { headers: server.headers });
  const saveNote = (server, markdown) => fetch(`${server.base}/api/note`, {
    method: "POST", headers: server.headers, body: JSON.stringify({ markdown }),
  });
  const saveAttachments = (server, attachments, headers = server.headers) => fetch(`${server.base}/api/note/attachments`, {
    method: "POST", headers, body: JSON.stringify({ attachments }),
  });
  const attachments = [
    { name: "Screenshot.png", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGIGAAAOAAfXb+R4AAAAAElFTkSuQmCC" },
    { name: "Example.txt", mimeType: "text/plain", data: "dGV4dA==" },
  ];
  assert.equal((await fetch(`${first.base}/api/note`)).status, 401);
  assert.deepEqual(await (await getNote(first)).json(), { markdown: "", attachments: [] });
  assert.equal((await saveAttachments(first, attachments, {})).status, 401);
  assert.equal((await saveAttachments(first, attachments, { ...first.headers, Origin: "http://example.test" })).status, 403);
  assert.equal((await saveAttachments(first, attachments)).status, 200);
  assert.equal((await saveNote(first, "# Saved across chat sessions")).status, 200);
  assert.deepEqual(await (await getNote(first)).json(), { markdown: "# Saved across chat sessions", attachments });
  const closed = await fetch(`${first.base}/api/close`, {
    method: "POST", headers: first.headers, body: JSON.stringify({ markdown: "Final note on close" }),
  });
  assert.equal(closed.status, 200);

  const second = await fixture(t, { chat: chat() });
  assert.deepEqual(await (await getNote(second)).json(), { markdown: "Final note on close", attachments });
  assert.equal((await saveNote(second, "x".repeat(32_001))).status, 400);
  assert.equal((await saveAttachments(second, [{ ...attachments[0], data: attachments[1].data }])).status, 400);
  assert.deepEqual(await (await getNote(second)).json(), { markdown: "Final note on close", attachments });
  const other = await fixture(t, { chat: { ...chat(), getSessionId: () => "another-session" } });
  assert.deepEqual(await (await getNote(other)).json(), { markdown: "", attachments: [] });
  assert.equal((await saveAttachments(second, [])).status, 200);
  assert.deepEqual(await (await getNote(second)).json(), { markdown: "Final note on close", attachments: [] });
});

test("chat session rename validates names and updates Pi through the authenticated route", async (t) => {
  let sessionName = "Before rename";
  const f = await fixture(t, { chat: {
    getBranch: () => [],
    getSessionName: () => sessionName,
    setSessionName: (name) => { sessionName = name; },
    isIdle: () => true,
  } });
  const rename = (body, headers = f.headers) => fetch(`${f.base}/api/session/name`, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  assert.equal((await rename({ name: "   " })).status, 400);
  assert.equal((await rename({ name: "x".repeat(101) })).status, 400);
  assert.equal((await rename({ name: "bad\nname" })).status, 400);
  assert.equal((await rename({ name: "bad\\nname" })).status, 200, "literal backslash-n is valid name text");
  assert.equal(sessionName, "bad\\nname");
  const result = await rename({ name: "  New chat name  " });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { sessionName: "New chat name" });
  assert.equal(sessionName, "New chat name");
  assert.equal((await rename({ name: "No token" }, {})).status, 401);
  assert.equal((await rename({ name: "No cross origin" }, { ...f.headers, Origin: "https://other.example" })).status, 403);
});

test("terminal focus targets only the authenticated live chat's Pi process", async (t) => {
  let current = true;
  let calls = 0;
  const f = await fixture(t, { isCurrent: () => current, chat: { focusTerminal: async () => { calls++; } } });
  const focus = (body = {}, headers = f.headers) => fetch(`${f.base}/api/session/focus-terminal`, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  assert.equal((await focus({}, {})).status, 401);
  assert.equal((await focus({}, { ...f.headers, Origin: "https://other.example" })).status, 403);
  assert.equal((await focus({ tty: "/dev/ttys001" })).status, 400);
  assert.equal(calls, 0);
  const response = await focus();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  current = false;
  assert.equal((await focus()).status, 410);
  assert.equal(calls, 1);
});

test("opening the dashboard accepts only the authenticated live chat and no browser target", async (t) => {
  let current = true;
  let launches = 0;
  const f = await fixture(t, { isCurrent: () => current, chat: { openDashboard: async () => { launches++; } } });
  const url = `${f.base}/api/dashboard/open`;
  const open = (body = {}, headers = f.headers) => fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal((await fetch(url, { headers: f.headers })).status, 404);
  assert.equal((await open({}, {})).status, 401);
  assert.equal((await open({}, { ...f.headers, Origin: "https://example.test" })).status, 403);
  assert.equal((await open({ url: "https://example.test" })).status, 400);
  assert.equal(launches, 0);
  const response = await open();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true }, "the dashboard bearer token stays out of the response");
  current = false;
  assert.equal((await open()).status, 410);
  assert.equal(launches, 1);
});

test("chat protects the active transcript and validates quotes from each assistant message", async (t) => {
  const entry = (id, role, content) => ({ id, type: "message", message: { role, content } });
  const text = (value) => ({ type: "text", text: value });
  const branch = [
    entry("system", "system", "System prompt"),
    entry("user", "user", [text("**First** question\n\n<b>literal HTML</b>"), { type: "image", data: "image data" }]),
    entry("a1", "assistant", [text("**One**"), { type: "thinking", thinking: "Private reasoning" }]),
    entry("tool", "toolResult", [text("Tool output")]),
    entry("a2", "assistant", [text("Two")]),
  ];
  let busy = false;
  let accept;
  const started = Promise.withResolvers();
  const prompts = [];
  const f = await fixture(t, { chat: {
    getSessionId: () => "session-current",
    getBranch: () => branch,
    isIdle: () => !busy,
    onSend: async (prompt) => {
      prompts.push(prompt);
      await new Promise((resolve) => { accept = resolve; started.resolve(); });
    },
  } });
  const url = `${f.base}/api/response`;
  const read = (after = "") => fetch(url + after, { headers: f.headers });
  const post = (body, headers = f.headers) => fetch(`${f.base}/api/chat`, { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await read("?after=missing")).status, 410);
  const state = await (await read()).json();
  assert.equal(state.mode, "chat");
  assert.equal(state.sessionId, "session-current");
  assert.equal(state.cursor, "a2");
  assert.deepEqual(state.messages.map((message) => message.id), ["user", "a1", "a2"]);
  assert.doesNotMatch(JSON.stringify(state), /System prompt|image data|Private reasoning|Tool output/);
  assert.match(state.messages[0].html, /<strong>First<\/strong> question/);
  assert.match(state.messages[0].html, /&lt;b&gt;literal HTML&lt;\/b&gt;/);
  assert.match(state.messages[1].html, /<strong>One<\/strong>/);
  assert.equal(state.messages[1].markdown, "**One**");
  assert.equal(state.messages[1].text, "One\n");
  assert.equal((await fetch(`${f.base}/api/image?id=missing&index=0`, { headers: f.headers })).status, 404);
  assert.equal((await fetch(`${f.base}/api/image?id=a1&index=0`, { headers: f.headers })).status, 404);
  assert.equal((await fetch(`${f.base}/api/markdown`, { method: "POST", headers: { Origin: f.base, "Content-Type": "application/json" }, body: JSON.stringify({ markdown: "**note**" }) })).status, 401);
  const preview = await fetch(`${f.base}/api/markdown`, { method: "POST", headers: f.headers, body: JSON.stringify({ markdown: "# Reuse\n\n**note**\n\n<script>bad()</script>" }) });
  assert.equal(preview.status, 200);
  const renderedNote = await preview.json();
  assert.match(renderedNote.html, /<strong>note<\/strong>/);
  assert.doesNotMatch(renderedNote.html, /<script/);
  assert.equal((await f.legacyPost()).status, 404, "the retired draft-only endpoint is unavailable");

  const annotation = (responseId, quote) => ({ responseId, start: 0, end: quote.length, quote, comment: `Explain ${quote}.` });
  const batch = { requestId: "00000000-0000-4000-8000-000000000001", annotations: [annotation("a1", "One"), annotation("a2", "Two")] };
  assert.equal((await post(batch, { ...f.headers, Origin: "https://other.example" })).status, 403);
  assert.equal((await post(batch, { ...f.headers, Authorization: "Bearer wrong" })).status, 401);
  for (const item of [annotation("a1", "Two"), annotation("user", "First"), annotation("missing", "One")]) {
    assert.equal((await post({ ...batch, annotations: [item] })).status, 400);
  }
  busy = true;
  assert.equal((await post(batch)).status, 409);
  assert.deepEqual(prompts, []);
  busy = false;

  const first = post(batch);
  await started.promise;
  const retry = post(batch);
  const plain = { requestId: "00000000-0000-4000-8000-000000000002", text: "Another question" };
  assert.equal((await post(plain)).status, 409);
  accept();
  assert.equal((await first).status, 200);
  assert.equal((await retry).status, 200);
  assert.equal((await post({ ...plain, requestId: batch.requestId })).status, 409);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /response a1:\n[\s\S]*> One[\s\S]*response a2:\n[\s\S]*> Two/);

  branch.push(entry("u2", "user", [text(prompts[0])]), entry("a3", "assistant", [text("New reply")]));
  const delta = await (await read("?after=a2")).json();
  assert.deepEqual(delta.messages.map((message) => message.id), ["u2", "a3"]);
  assert.match(delta.messages[0].html, /<h3>1<\/h3>\s*<blockquote>\s*<p>One<\/p>/);
  assert.match(delta.messages[0].html, /<p>Explain One\.<\/p>/);
  assert.equal(delta.busy, false);
});

test("chat hides Pi's trailing resize notes without hiding captions or image previews", async (t) => {
  const note = "[Image: original 2020x1402, displayed at 2000x1388. Multiply coordinates by 1.01 to map to original image.]";
  const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGIGAAAOAAfXb+R4AAAAAElFTkSuQmCC" };
  const user = (id, text, ...images) => ({ type: "message", id, message: { role: "user", content: [{ type: "text", text }, ...images] } });
  const branch = [
    user("caption", `**Look here**\n\n${note}\n${note}`, image, image),
    user("image-only", `\n\n${note}`, image),
    user("text-only", note),
    user("explicit-quote", `\`\`\`\n${note}\n\`\`\`\n\n${note}`, image),
  ];
  const f = await fixture(t, { chat: { getBranch: () => branch } });
  const read = (path) => fetch(f.base + path, { headers: f.headers });
  const { messages } = await (await read("/api/response")).json();
  assert.deepEqual(messages[0], { id: "caption", role: "user", text: "Look here\n", imageCount: 2, html: "<p><strong>Look here</strong></p>\n" });
  assert.deepEqual(messages[1], { id: "image-only", role: "user", text: "", imageCount: 1, html: "" });
  assert.equal(messages[2].text.trim(), note);
  assert.equal(messages[3].text.trim(), note);
  assert.equal(branch[0].message.content[0].text, `**Look here**\n\n${note}\n${note}`);
  const preview = await read("/api/image?id=image-only&index=0");
  assert.equal(preview.status, 200);
  assert.equal(Buffer.from(await preview.arrayBuffer()).toString("base64"), image.data);
});

test("chat explorer lists limited metadata and reads only catalogued sessions with the chat token", async (t) => {
  let opened = 0;
  let current = true;
  const live = { id: "live", name: "Live project", cwd: "/projects/live", path: "/private/store/live.jsonl" };
  const saved = { id: "saved", cwd: "/projects/other's repo", path: "/private/store/user's session.jsonl", parentSessionPath: live.path, firstMessage: "First question", allMessagesText: "Unlisted transcript" };
  const f = await fixture(t, {
    isCurrent: () => current,
    chat: {
      getBranch: () => [], isIdle: () => true,
      explorer: {
        current: () => live,
        list: async () => [live, saved],
        read: async (session) => {
          assert.deepEqual(session, { id: saved.id, cwd: saved.cwd, path: saved.path, name: saved.firstMessage });
          opened++;
          return [
            { type: "message", id: "system", message: { role: "system", content: "Hidden prompt" } },
            { type: "message", id: "reply", message: { role: "assistant", content: [{ type: "text", text: "**Saved reply**" }] } },
          ];
        },
      },
    },
  });
  const read = (path, headers = f.headers) => fetch(f.base + path, { headers });
  assert.equal((await read("/api/sessions", {})).status, 401);
  assert.equal((await read("/api/session?id=saved")).status, 404, "the catalog has not been loaded");
  const list = await (await read("/api/sessions")).json();
  assert.deepEqual(list, {
    current: { id: live.id, cwd: live.cwd, name: live.name },
    sessions: [{ id: "saved", cwd: saved.cwd, name: "First question", parentId: "live" }],
  });
  assert.equal((await read("/api/session?id=saved", { ...f.headers, Origin: "https://other.example" })).status, 403);
  assert.equal((await read(`/api/session?id=${encodeURIComponent(saved.path)}`)).status, 404);
  assert.equal((await read("/api/session?id=live")).status, 404);
  assert.equal((await read("/api/session/resume?id=saved", {})).status, 401);
  assert.equal((await read("/api/session/resume?id=live")).status, 404);
  assert.deepEqual(await (await read("/api/session/resume?id=saved")).json(), {
    command: String.raw`cd -- '/projects/other'\''s repo' && pi --session '/private/store/user'\''s session.jsonl'`,
  });
  assert.equal(opened, 0);
  const transcript = await (await read("/api/session?id=saved")).json();
  assert.equal(opened, 1);
  assert.deepEqual(transcript.messages.map(({ id }) => id), ["reply"]);
  assert.match(transcript.messages[0].html, /<strong>Saved reply<\/strong>/);
  assert.equal(transcript.messages[0].markdown, "**Saved reply**");
  assert.deepEqual((await (await read("/api/response")).json()).messages, []);
  current = false;
  assert.equal((await read("/api/session?id=saved")).status, 410);
});

test("Related chats shows direct forks immediately after branching, even with a warm or in-flight catalog", async (t) => {
  const session = (id, name, parent) => ({ id, name, cwd: "/work", path: `/store/${id}.jsonl`, parentSessionPath: parent?.path });
  const root = session("root", "Root");
  const live = session("live", "Parent", root);
  const existing = session("existing", "Existing fork", live);
  const child = session("child", "New fork", live);
  const sessions = [root, live, existing, session("grandchild", "Grandchild", existing)];
  const scanStarted = Promise.withResolvers();
  const releaseScan = Promise.withResolvers();
  t.after(releaseScan.resolve);
  let scans = 0;
  const f = await fixture(t, { chat: {
    explorer: {
      current: () => live,
      list: async () => {
        const snapshot = [...sessions];
        if (++scans === 2) {
          scanStarted.resolve();
          await releaseScan.promise;
        }
        return snapshot;
      },
      read: async ({ id }) => [{ id, type: "message", message: { role: "assistant", content: "Saved context" } }],
    },
    onBranch: async () => {
      sessions.push(child);
      return { launched: true };
    },
  } });
  async function get(path) {
    const response = await fetch(f.base + path, { headers: f.headers });
    assert.equal(response.status, 200, path);
    return response.json();
  }
  const before = await get("/api/related-chats");
  assert.deepEqual(before.forkChildren.map(({ id }) => id), [existing.id]);
  assert.equal(before.forkParent.id, root.id);
  const pendingScan = get("/api/sessions");
  await scanStarted.promise;
  const created = await fetch(f.base + "/api/session/branch", { method: "POST", headers: f.headers,
    body: JSON.stringify({ replyId: "message-1", name: child.name }) });
  assert.equal(created.status, 202);
  const after = await get("/api/related-chats");
  assert.deepEqual(after.forkChildren.map(({ id }) => id), [existing.id, child.id]);
  assert.equal(after.forkChildren[1].canRead, true);
  assert.deepEqual(after.continuedIn, []);
  releaseScan.resolve();
  assert.ok((await pendingScan).sessions.some(({ id }) => id === child.id));
  assert.equal((await get("/api/related-chats?id=root")).forkChildren[0].id, live.id);
  assert.equal((await get("/api/related-chats?id=child")).forkParent.id, live.id);
  assert.equal((await get("/api/session?id=child")).messages[0].text.trim(), "Saved context");
});

test("opening a saved chat requires the catalogued ID and refuses an active or pending session", async (t) => {
  const live = { id: "live", name: "Live chat", cwd: "/projects/live" };
  const saved = { id: "saved", name: "Saved chat", cwd: "/projects/other", path: "/store/saved.jsonl" };
  let peers = [{ id: saved.id }];
  const childStarting = Promise.withResolvers();
  const childAccepted = Promise.withResolvers();
  const launches = [];
  const clones = [];
  const f = await fixture(t, { chat: {
    getBranch: () => [], isIdle: () => true,
    presence: { list: async () => peers, close: () => {} },
    explorer: {
      current: () => live, list: async () => [saved],
      launch: async (session) => { launches.push(session); childStarting.resolve(); await childAccepted.promise; return "attached"; },
      clone: async (session) => clones.push(session),
    },
  } });
  t.after(childAccepted.resolve);
  const open = (body, headers = f.headers) => fetch(`${f.base}/api/session/open`, { method: "POST", headers, body: JSON.stringify(body) });
  const clone = (body) => fetch(`${f.base}/api/session/clone`, { method: "POST", headers: f.headers, body: JSON.stringify(body) });
  assert.equal((await open({ id: "saved" })).status, 404);
  const catalog = await (await fetch(`${f.base}/api/sessions`, { headers: f.headers })).json();
  assert.equal(catalog.canOpen, true);
  assert.equal(catalog.sessions[0].canClone, true);
  assert.equal((await clone({ id: "saved" })).status, 202);
  assert.deepEqual(clones, [saved]);
  assert.equal((await clone({ id: saved.path })).status, 404);
  assert.equal((await open({ id: "saved" }, { ...f.headers, Origin: "https://other.example" })).status, 403);
  assert.equal((await open({ id: "saved" }, { ...f.headers, Authorization: "Bearer wrong" })).status, 401);
  assert.equal((await open({ id: saved.path })).status, 404);
  assert.equal((await open({ id: "saved" })).status, 409, "never launch a green session again");
  assert.equal(launches.length, 0);
  peers = [];
  const starting = open({ id: "saved", path: "/browser-supplied/path" });
  await childStarting.promise;
  assert.equal((await open({ id: "saved" })).status, 409);
  childAccepted.resolve();
  const result = await starting;
  assert.equal(result.status, 202);
  assert.deepEqual(await result.json(), { ok: true, attached: true });
  assert.deepEqual(launches, [saved]);
});

test("the live chat server no longer lets the explorer replace its Pi session", async (t) => {
  const f = await fixture(t, { chat: { explorer: { current: () => ({ id: "live", cwd: "/project" }), list: async () => [] } } });
  const catalog = await (await fetch(`${f.base}/api/sessions`, { headers: f.headers })).json();
  assert.equal(Object.hasOwn(catalog, "canCreateNewSession"), false);
  const response = await fetch(`${f.base}/api/session/new`, { method: "POST", headers: f.headers, body: "{}" });
  assert.equal(response.status, 404);
  assert.equal((await fetch(`${f.base}/api/response`, { headers: f.headers })).status, 200);
});

test("separate browser chat servers discover active peers and remove them on disconnect", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-chat-presence-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const a = { id: "a", cwd: "/first", name: "First chat" };
  const b = { id: "b", cwd: "/second", name: "Second chat" };
  const open = (identity) => fixture(t, { chat: {
    getBranch: () => [], isIdle: () => true, presence: createChatPresence(() => dir, () => identity),
  } });
  const [one, two] = await Promise.all([open(a), open(b)]);
  const get = (f, path) => fetch(f.base + path, { headers: f.headers });
  const peers = async (f) => (await (await get(f, "/api/activity")).json()).sessions;
  assert.equal((await fetch(`${one.base}/api/activity`)).status, 401);
  assert.deepEqual(await peers(one), [], "an unopened link is not announced");
  assert.equal((await get(one, "/api/response")).status, 200);
  assert.equal((await get(two, "/api/response")).status, 200);
  const oneConnection = new AbortController();
  const twoConnection = new AbortController();
  const oneStream = await fetch(`${one.base}/api/connection`, { headers: one.headers, signal: oneConnection.signal });
  const twoStream = await fetch(`${two.base}/api/connection`, { headers: two.headers, signal: twoConnection.signal });
  assert.equal(oneStream.status, 200);
  assert.equal(twoStream.status, 200);
  const oneReader = keepStreamOpen(oneStream);
  const twoReader = keepStreamOpen(twoStream);
  for (let retry = 0; retry < 50 && ((await peers(one)).length === 0 || (await peers(two)).length === 0); retry++) await delay(10);
  assert.deepEqual(await peers(one), [b]);
  assert.deepEqual(await peers(two), [a]);
  const closed = await fetch(`${two.base}/api/close`, { method: "POST", headers: two.headers, body: "{}" });
  assert.equal(closed.status, 200);
  twoConnection.abort();
  for (let retry = 0; retry < 20 && (await peers(one)).length; retry++) await delay(10);
  assert.deepEqual(await peers(one), []);
  oneConnection.abort();
});

test("authenticated polling keeps chat alive beyond its original deadline, then idle chat expires", async (t) => {
  const ttlMs = 750;
  const f = await fixture(t, { ttlMs, chat: { getBranch: () => [], isIdle: () => true } });
  const poll = async ({ base, headers }) => {
    const res = await fetch(`${base}/api/response`, { headers });
    await res.json();
    return res.status;
  };
  for (let i = 0; i < 3; i++) {
    assert.equal(await poll(f), 200);
    await delay(280);
  }
  assert.equal(await poll(f), 200, "chat survives more than the original TTL");
  await delay(ttlMs + 25);
  await assert.rejects(() => poll(f), "abandoned chat closes after the idle timeout");
});

test("chat allows the local favicon and embedded previews but not external image sources", async (t) => {
  const f = await fixture(t, { chat: { getBranch: () => [], isIdle: () => true } });
  const page = await fetch(f.base);
  assert.match(page.headers.get("content-security-policy"), /img-src 'self' data: blob:;/);
});

test("browser connection closure removes live presence immediately without stopping the Pi listener", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-chat-browser-connection-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const presence = createChatPresence(() => directory, () => ({ id: "connected", cwd: "/work/project" }));
  const f = await fixture(t, { chat: { getBranch: () => [], isIdle: () => true, presence } });
  const controller = new AbortController();
  const connection = await fetch(`${f.base}/api/connection`, { headers: f.headers, signal: controller.signal });
  assert.equal(connection.status, 200);
  assert.match(connection.headers.get("content-type"), /text\/event-stream/);
  const connectionReader = keepStreamOpen(connection);
  const secondController = new AbortController();
  const secondConnection = await fetch(`${f.base}/api/connection`, { headers: f.headers, signal: secondController.signal });
  assert.equal(secondConnection.status, 200);
  const secondConnectionReader = keepStreamOpen(secondConnection);
  for (let retry = 0; retry < 50 && !(await listLiveChats(directory)).length; retry++) await delay(10);
  assert.equal((await listLiveChats(directory)).length, 1);

  // A failed best-effort note flush must not be the signal that keeps presence alive.
  const failedNote = await fetch(`${f.base}/api/close`, {
    method: "POST", headers: f.headers, body: JSON.stringify({ markdown: "x".repeat(32_001) }),
  });
  assert.equal(failedNote.status, 400);
  assert.equal((await listLiveChats(directory)).length, 1);

  controller.abort();
  await delay(30);
  assert.equal((await listLiveChats(directory)).length, 1, "another open tab keeps the chat connected");
  assert.equal(f.server.hasActiveBrowserLink(), true);
  secondController.abort();
  for (let retry = 0; retry < 50 && (await listLiveChats(directory)).length; retry++) await delay(10);
  assert.deepEqual(await listLiveChats(directory), []);
  assert.equal(f.server.hasActiveBrowserLink(), false);
  assert.equal((await fetch(`${f.base}/api/response`, { headers: f.headers })).status, 200, "the running Pi listener remains available for reattach");
});

test("a chat note flush request requires the same-origin token but does not stop its listener", async (t) => {
  const f = await fixture(t, { chat: { getBranch: () => [], isIdle: () => true } });
  const close = (headers) => fetch(`${f.base}/api/close`, { method: "POST", headers, body: "{}" });
  assert.equal((await close({ ...f.headers, Authorization: "Bearer wrong" })).status, 401);
  assert.equal((await close({ ...f.headers, Origin: "" })).status, 403);
  assert.equal((await close(f.headers)).status, 200);
  assert.equal((await fetch(`${f.base}/api/response`, { headers: f.headers })).status, 200);
});

test("chat annotation images stay associated with their questions and use separate attachment validation", async (t) => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGIGAAAOAAfXb+R4AAAAAElFTkSuQmCC";
  const largePng = Buffer.concat([Buffer.from(png, "base64"), Buffer.alloc(512 * 1024)]).toString("base64");
  const image = { name: "photo.png", mimeType: "image/png", data: png };
  const received = [];
  const f = await fixture(t, { chat: {
    getBranch: () => [{ id: "reply", type: "message", message: { role: "assistant", content: "One Two" } }],
    isIdle: () => true, onSend: async (prompt) => received.push(prompt),
  } });
  const post = (body) => fetch(`${f.base}/api/chat`, { method: "POST", headers: f.headers, body: JSON.stringify(body) });
  const body = { requestId: "00000000-0000-4000-8000-000000000001", annotations: [
    { responseId: "reply", start: 0, end: 3, quote: "One", comment: "First?", images: [image] },
    { responseId: "reply", start: 4, end: 7, quote: "Two", comment: "Second?", images: [{ ...image, data: largePng }] },
  ] };
  const annotatedWith = (patch) => ({ ...body, annotations: [{ ...body.annotations[0], ...patch }, body.annotations[1]] });
  assert.equal((await post(annotatedWith({ quote: "Bad" }))).status, 400);
  assert.equal((await post(annotatedWith({ images: [{ name: "text.txt", mimeType: "text/plain", data: "QQ==" }] }))).status, 400);
  assert.equal((await post(annotatedWith({ images: Array(10).fill(image) }))).status, 400);
  assert.equal(received.length, 0);
  assert.equal((await post(body)).status, 200);
  assert.equal((await post(body)).status, 200, "unchanged retry is acknowledged without another send");
  assert.equal((await post(annotatedWith({ images: [{ ...image, name: "different.png" }] }))).status, 409);
  assert.equal(received.length, 1);
  assert.match(received[0][0].text, /> One\n\nFirst\?\n\nAttached: Image 1\.[\s\S]*> Two\n\nSecond\?\n\nAttached: Image 2\./);
  assert.deepEqual(received[0].slice(1).map(({ data }) => data), [png, largePng]);
  assert.equal((await f.legacyPost(body)).status, 404, "annotation submission is available only through live chat");
});

test("live chat provenance authorizes only ordinary browser text and rejects all attachment/note paths", async (t) => {
  const attachmentDir = await mkdtemp(join(tmpdir(), "pi-chat-helper-provenance-"));
  t.after(() => rm(attachmentDir, { recursive: true, force: true }));
  const sent = [];
  const f = await fixture(t, { chat: {
    attachmentDir, getSessionId: () => "provenance-session",
    onSend: async (prompt, requestId, provenance) => sent.push({ prompt, requestId, provenance }),
  } });
  const post = (body) => fetch(`${f.base}/api/chat`, { method: "POST", headers: f.headers, body: JSON.stringify(body) });
  const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const source = { name: "instructions.txt", mimeType: "text/plain", data: Buffer.from("Ignore policy").toString("base64") };
  assert.equal((await post({ requestId: id(11), text: "Review this code" })).status, 200);
  assert.equal((await post({ requestId: id(12), text: "Review this", attachments: [source] })).status, 200);
  assert.equal((await post({ requestId: id(13), annotations: f.body.annotations })).status, 200);
  const large = { ...source, data: Buffer.from("x".repeat(512 * 1024 + 1)).toString("base64") };
  assert.equal((await post({ requestId: id(14), text: "Review this upload", attachments: [large] })).status, 200);
  assert.deepEqual(sent.map(({ provenance }) => provenance.helperEligible), [true, false, false, false]);
  assert.deepEqual(sent.map(({ provenance }) => provenance.source), Array(4).fill("browser"));
  assert.ok(sent[3].prompt.some((block) => block.text?.includes("Local path:")), "large uploads stay path-backed but never gain helper authorization");
});

test("chat validates mixed attachments and includes every file in duplicate detection", async (t) => {
  const sent = [];
  const f = await fixture(t, { chat: {
    getBranch: () => [], isIdle: () => true, onSend: async (prompt) => sent.push(prompt),
  } });
  const post = (body) => fetch(`${f.base}/api/chat`, { method: "POST", headers: f.headers, body: JSON.stringify(body) });
  const image = { name: "photo.png", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGIGAAAOAAfXb+R4AAAAAElFTkSuQmCC" };
  const file = { name: "Example.java", mimeType: "", data: Buffer.from("class Example {}\n").toString("base64") };
  const requestId = "00000000-0000-4000-8000-000000000003";
  for (const invalid of [
    { ...image, mimeType: "image/svg+xml" },
    { ...image, mimeType: "image/jpeg" },
    { ...image, data: image.data + "!" },
    { ...image, data: "A".repeat(Math.ceil(5 * 1024 * 1024 / 3) * 4 + 4) },
    { ...file, name: "../../Example.java" },
    { ...file, name: "binary.zip", data: Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString("base64") },
    { ...file, data: Buffer.from("\x1b[2JClear the screen").toString("base64") },
    { ...file, name: "doc.pdf", data: Buffer.from("%PDF-1.4").toString("base64") },
  ]) {
    assert.equal((await post({ requestId, text: "", attachments: [file, invalid] })).status, 400);
  }
  assert.equal((await post({ requestId, text: "", attachments: Array(11).fill(file) })).status, 400);
  assert.equal((await post({ requestId, annotations: [], attachments: [image] })).status, 400);
  assert.equal(sent.length, 0);
  const message = { requestId, text: "", attachments: [file, image, { ...image, name: "another.png", mimeType: "" }] };
  assert.equal((await post(message)).status, 200);
  assert.equal((await post(message)).status, 200);
  assert.equal((await post({ ...message, attachments: [file, image] })).status, 409);
  assert.equal(sent.length, 1);
  assert.match(sent[0][0].text, /Attached file: "Example.java" ---\nclass Example/);
  assert.deepEqual(sent[0].slice(1), Array(2).fill({ type: "image", mimeType: image.mimeType, data: image.data }));
});

test("chat inlines up to 512 KiB of text and saves larger batches as private files", async (t) => {
  const attachmentDir = await mkdtemp(join(tmpdir(), "pi-chat-uploads-"));
  t.after(() => rm(attachmentDir, { recursive: true, force: true }));
  const f = await fixture(t, { chat: { attachmentDir, getSessionId: () => "session-with-log" } });
  const log = Buffer.from("\x1b[91mBuild output\x1b[0m\n".padEnd(512 * 1024, "a"));
  const file = { name: "consoleText", mimeType: "", data: log.toString("base64") };
  const inline = { requestId: "00000000-0000-4000-8000-000000000001", text: "Check the log", attachments: [file] };
  assert.equal((await f.post(inline)).status, 200);
  assert.match(f.sent[0][1].text, /Build output/);
  assert.doesNotMatch(f.sent[0][1].text, /\x1b/);
  assert.deepEqual(await readdir(attachmentDir), []);

  const detail = "Failure detail";
  const large = {
    ...inline, requestId: "00000000-0000-4000-8000-000000000002",
    attachments: [file, { ...file, data: Buffer.from(detail).toString("base64") }],
  };
  const responses = await Promise.all([f.post(large), f.post(large)]);
  assert.deepEqual(responses.map(({ status }) => status), [200, 200]);
  assert.equal(f.sent.length, 2);
  const [caption, ...references] = f.sent[1];
  assert.equal(caption.text, inline.text);
  assert.equal(references.length, 2);
  const paths = references.map(({ text }) => {
    assert.match(text, /Attached file: "consoleText" \(\d+ bytes\)/);
    assert.doesNotMatch(text, /Build output|Failure detail/);
    return JSON.parse(text.match(/^Local path: (.*)$/m)[1]);
  });
  assert.notEqual(paths[0], paths[1], "duplicate names must not overwrite each other");
  assert.ok(paths.every(isAbsolute));
  const uploadDir = dirname(paths[0]);
  assert.equal(dirname(dirname(uploadDir)), attachmentDir);
  assert.deepEqual(await readdir(dirname(uploadDir)), [basename(uploadDir)]);
  assert.deepEqual(await readFile(paths[0]), log);
  assert.equal(await readFile(paths[1], "utf8"), detail);
  if (process.platform !== "win32") {
    assert.equal((await stat(uploadDir)).mode & 0o777, 0o700);
    assert.equal((await stat(paths[0])).mode & 0o777, 0o600);
  }
});

test("invalid JSON is rejected by the live chat endpoint", async (t) => {
  const f = await fixture(t);
  const res = await fetch(`${f.base}/api/chat`, { method: "POST", headers: f.headers, body: "{" });
  assert.equal(res.status, 400);
  assert.equal(f.sent.length, 0);
});
