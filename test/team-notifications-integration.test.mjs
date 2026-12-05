import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, request } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const port = 49173;
const repo = resolve(fileURLToPath(new URL("..", import.meta.url)));
const startScript = `
import { startChatServer } from ${JSON.stringify(new URL("../src/server.ts", import.meta.url).href)};
const team = { snapshot: () => ({ revision: 0, roles: [], messages: [] }), close() {} };
const sessionId = process.env.TEST_SESSION_ID;
let current = true;
process.stdin.setEncoding("utf8");
let startPi;
const startSignal = new Promise((resolve) => { startPi = resolve; });
process.stdin.on("data", (command) => {
  for (const line of command.split("\\n")) {
    if (line.trim() === "go") startPi();
    if (line.trim() === "expire") current = false;
  }
});
console.log(JSON.stringify({ ready: true }));
await startSignal;
const server = await startChatServer({ isCurrent: () => current, chat: { team, getSessionId: () => sessionId, getBranch: () => [], isIdle: () => true } });
console.log(JSON.stringify({ url: server.url }));
process.on("SIGTERM", () => { server.close(); setTimeout(() => process.exit(0), 50).unref(); });
setInterval(() => {}, 1000);
`;

async function launch(home, sessionId, { paused = false } = {}) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", startScript], {
    cwd: repo, env: { ...process.env, HOME: home, TEST_SESSION_ID: sessionId }, stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "", errors = "", info;
  const lines = [], pending = [];
  child.stderr.setEncoding("utf8").on("data", (part) => { errors += part; });
  child.stdout.setEncoding("utf8").on("data", (part) => {
    buffer += part;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      const waiter = pending.shift();
      if (waiter) waiter.resolve(line); else lines.push(line);
    }
  });
  child.once("exit", (code) => { for (const waiter of pending.splice(0)) waiter.reject(new Error(`Pi subprocess exited (${code}): ${errors}`)); });
  const nextLine = () => lines.length ? Promise.resolve(lines.shift()) : new Promise((resolve, reject) => pending.push({ resolve, reject }));
  const timer = setTimeout(() => child.kill("SIGTERM"), 12000);
  try {
    assert.deepEqual(JSON.parse(await nextLine()), { ready: true }, "subprocess reached startup barrier");
    const start = async () => {
      child.stdin.write("go\n");
      info = JSON.parse(await nextLine());
      return info;
    };
    if (!paused) await start();
    return { child, get info() { return info; }, start, errors: () => errors, expire: () => child.stdin.write("expire\n"), stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await Promise.race([exited, delay(3000, undefined, { ref: false })]);
    } };
  } finally { clearTimeout(timer); }
}
async function bootstrap(proc) {
  const url = new URL(proc.info.url), origin = url.origin, token = url.hash.slice(1);
  const response = await fetch(`${origin}/api/team`, { headers: { Authorization: `Bearer ${token}`, Origin: origin } });
  assert.equal(response.status, 200);
  return { origin, token, data: await response.json() };
}
async function fetchCompanionAndAttach(data) {
  const notification = data.data.notifications;
  const page = await fetch(notification.origin);
  assert.equal(page.status, 200, "actual notification page is reachable");
  assert.match(await page.text(), /Pi Chat Teams notifications/);
  const attached = await fetch(`${notification.origin}/attach`, {
    method: "POST", headers: { Origin: notification.origin, "Content-Type": "application/json" },
    body: JSON.stringify({ ticket: notification.ticket, attachment: notification.attachment, chatOrigin: data.origin }),
  });
  assert.equal(attached.status, 200, "fresh authenticated bootstrap attaches to companion");
  return attached.json();
}
async function waitFor(predicate, message, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate()) return;
    await delay(80);
  }
  assert.fail(message);
}
async function withHome(fn) {
  const home = await mkdtemp(join(tmpdir(), "pi-notifications-integration-"));
  try { await fn(home); } finally { await rm(home, { recursive: true, force: true }); }
}

test("Separate live Pi chats and a reopened chat use one actual notification origin", async () => {
  await withHome(async (home) => {
    const a = await launch(home, "session-a", { paused: true });
    const b = await launch(home, "session-b", { paused: true });
    try {
      await Promise.all([a.start(), b.start()]);
      const first = await bootstrap(a), second = await bootstrap(b);
      assert.notEqual(first.origin, second.origin);
      assert.equal(first.data.notifications.available, true);
      assert.equal(second.data.notifications.available, true);
      const shared = first.data.notifications.origin;
      assert.equal(second.data.notifications.origin, shared);
      assert.notEqual(shared, first.origin);
      assert.notEqual(shared, second.origin);
      const attachedA = await fetchCompanionAndAttach(first), attachedB = await fetchCompanionAndAttach(second);
      assert.equal(attachedA.origin, first.origin);
      assert.equal(attachedB.origin, second.origin);
      assert.notEqual(attachedA.preference, attachedB.preference);
      assert.notEqual(attachedA.attachment, attachedB.attachment);
      await a.stop();
      const reopenedProcess = await launch(home, "session-a");
      try {
        const reopened = await bootstrap(reopenedProcess);
        assert.equal(reopened.data.notifications.origin, shared);
        assert.equal(reopened.data.notifications.preference, first.data.notifications.preference);
        assert.equal((await fetchCompanionAndAttach(reopened)).preference, first.data.notifications.preference);
      } finally { await reopenedProcess.stop(); }
    } finally { await a.stop(); await b.stop(); }
  });
});

test("Notification listener ownership recovers at the same address and collisions fail closed", async () => {
  await withHome(async (home) => {
    const owner = await launch(home, "owner-session");
    const peer = await launch(home, "peer-session");
    try {
      const one = await bootstrap(owner), two = await bootstrap(peer);
      assert.equal(one.data.notifications.origin, `http://127.0.0.1:${port}`);
      assert.equal(two.data.notifications.origin, one.data.notifications.origin);
      const chatUrl = `${two.origin}/api/response`;
      await owner.stop();
      let recovered;
      await waitFor(async () => {
        recovered = await bootstrap(peer);
        if (!recovered.data.notifications.available) return false;
        try { return (await fetch(recovered.data.notifications.origin)).status === 200; }
        catch { return false; }
      }, "peer did not reclaim and serve the shared notification listener");
      assert.equal(recovered.data.notifications.origin, one.data.notifications.origin);
      assert.equal((await fetchCompanionAndAttach(recovered)).preference, two.data.notifications.preference);
      const poll = await fetch(chatUrl, { headers: { Authorization: `Bearer ${two.token}`, Origin: two.origin } });
      assert.equal(poll.status, 200, "the same chat endpoint remains live after notification listener recovery");
    } finally { await owner.stop(); await peer.stop(); }

    const blocker = createServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/plain" }); res.end("unverified"); });
    await new Promise((resolve, reject) => { blocker.once("error", reject); blocker.listen(port, "127.0.0.1", resolve); });
    const occupied = await launch(home, "collision-session");
    try {
      const data = await bootstrap(occupied);
      assert.notEqual(data.data.notifications.available, true);
      assert.match(data.data.notifications.reason, /unavailable|occupied/i);
      const chatPoll = await fetch(`${data.origin}/api/response`, { headers: { Authorization: `Bearer ${data.token}`, Origin: data.origin } });
      assert.equal(chatPoll.status, 200, "notification collision leaves authenticated chat polling available");
    } finally {
      await occupied.stop();
      await new Promise((resolve) => blocker.close(resolve));
    }
  });
});

test("Notification bootstrap preserves chat HTTP authentication and isolation", async () => {
  await withHome(async (home) => {
    const process = await launch(home, "isolation-session");
    const sibling = await launch(home, "sibling-session");
    try {
      const data = await bootstrap(process), notification = data.data.notifications;
      assert.ok(notification.ticket);
      assert.equal((await fetch(`${data.origin}/api/team`)).status, 401);
      assert.equal((await fetch(`${data.origin}/api/team`, { headers: { Authorization: `Bearer ${new URL(sibling.info.url).hash.slice(1)}`, Origin: data.origin } })).status, 401, "sibling chat bearer cannot obtain this bootstrap");
      assert.equal((await fetch(`${data.origin}/api/team`, { headers: { Authorization: `Bearer ${data.token}`, Origin: "http://localhost" } })).status, 403);
      const page = await fetch(notification.origin);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /Pi Chat Teams notifications/);
      const absent = await fetch(`${notification.origin}/api/response`, { headers: { Origin: notification.origin } });
      assert.equal(absent.status, 404, "same-origin ordinary chat route is not served");
      const foreign = await fetch(`${notification.origin}/api/response`, { headers: { Origin: data.origin } });
      assert.equal(foreign.status, 403, "foreign Origin is rejected before route lookup");
      assert.equal((await fetch(`${notification.origin}/api/session?id=private`, { headers: { Origin: notification.origin } })).status, 404);
      const invalid = await fetch(`${notification.origin}/attach`, {
        method: "POST", headers: { Origin: notification.origin, "Content-Type": "application/json" },
        body: JSON.stringify({ ticket: notification.ticket, attachment: notification.attachment, chatOrigin: "http://localhost" }),
      });
      assert.equal(invalid.status, 403, "ticket cannot attach to a different chat origin");
      const status = await new Promise((resolve, reject) => {
        const req = request(`${data.origin}/api/response`, { headers: { Authorization: `Bearer ${data.token}`, Origin: data.origin, Host: "127.0.0.1:1" } }, (res) => { res.resume(); resolve(res.statusCode); });
        req.on("error", reject);
        req.end();
      });
      assert.equal(status, 403, "bad Host remains rejected");
      process.expire();
      await waitFor(async () => (await fetch(`${data.origin}/api/team`, { headers: { Authorization: `Bearer ${data.token}`, Origin: data.origin } })).status === 410, "expired chat still returned a bootstrap");
    } finally { await process.stop(); await sibling.stop(); }
  });
});
