import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { link, mkdir, open, unlink } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setLocalPageHeaders } from "./loopback-http.ts";
import { readWebAsset } from "./web-assets.ts";

// This port is deliberately fixed: browser permission is scoped to this one origin.
export const TEAM_NOTIFICATION_PORT = 49173;
const serviceOrigin = `http://127.0.0.1:${TEAM_NOTIFICATION_PORT}`;
const keyPath = join(homedir(), ".pi-chat-notification-key-v1");
let sharedKeyPromise;
let localService;
let nextAcquireAt = 0;
let remoteVerifiedUntil = 0;
let acquireDelay = 100;

export function createTeamNotificationLease(acquire) {
  let current;
  let pending;
  let closed = false;
  const unavailable = { available: false, reason: "The shared notification service is unavailable.", release() {} };
  return {
    get() {
      if (closed) return Promise.resolve(unavailable);
      if (current?.available && current.owned) return Promise.resolve(current);
      if (pending) return pending;
      const acquisition = Promise.resolve().then(acquire).catch(() => unavailable).then((candidate) => {
        if (closed) { candidate?.release?.(); return unavailable; }
        const next = candidate ?? unavailable;
        if (current && current !== next) current.release?.();
        current = next;
        return current;
      }).finally(() => { if (pending === acquisition) pending = undefined; });
      pending = acquisition;
      return acquisition;
    },
    close() {
      if (closed) return;
      closed = true;
      const previous = current;
      current = undefined;
      previous?.release?.();
    },
  };
}

async function loadKey() {
  if (sharedKeyPromise) return sharedKeyPromise;
  sharedKeyPromise = (async () => {
    await mkdir(homedir(), { recursive: true, mode: 0o700 });
    const temporary = `${keyPath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try { await handle.writeFile(randomBytes(32)); await handle.sync(); } finally { await handle.close(); }
      try { await link(temporary, keyPath); } catch (error) { if (error.code !== "EEXIST") throw error; }
    } finally { await unlink(temporary).catch(() => {}); }
    const handle = await open(keyPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size !== 32 || (info.mode & 0o077) !== 0 || (typeof process.getuid === "function" && info.uid !== process.getuid())) {
        throw new Error("Notification service identity is not a private user-owned file.");
      }
      return await handle.readFile();
    } finally { await handle.close(); }
  })().catch((error) => { sharedKeyPromise = undefined; throw error; });
  return sharedKeyPromise;
}
const mac = (key, text) => createHmac("sha256", key).update(text).digest("hex");

async function answerChallenge(key) {
  return new Promise((resolve, reject) => {
    import("node:http").then(({ request }) => {
      const nonce = randomBytes(24).toString("hex");
      let settled = false;
      const finish = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
      const timer = setTimeout(() => { call.destroy(); finish(false); }, 1500);
      const call = request(`${serviceOrigin}/.well-known/pi-chat-notification-v1?nonce=${nonce}`, (res) => {
        let body = ""; res.setEncoding("utf8");
        res.on("data", (part) => { body += part; if (body.length > 1024) { res.destroy(); finish(false); } });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body), proof = Buffer.from(parsed.proof ?? ""), expected = Buffer.from(mac(key, nonce));
            finish(res.statusCode === 200 && parsed.version === 1 && proof.length === expected.length && timingSafeEqual(proof, expected));
          } catch { finish(false); }
        });
      });
      call.on("error", () => finish(false)); call.end();
    }).catch(reject);
  });
}
function notificationHtml() {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Pi Chat notifications</title><main><h1>Pi Chat Teams notifications</h1><p id="status">Waiting for a chat to connect.</p><button id="enable" type="button">Enable desktop notifications</button></main><script src="/companion.js" defer></script>`;
}

/** Acquire or join the single fixed notification origin. Never choose an alternate port. */
export async function acquireTeamNotificationService() {
  const key = await loadKey();
  if (localService) { localService.refs++; return localService.handle(); }
  if (Date.now() < remoteVerifiedUntil) return { origin: serviceOrigin, available: true, owned: false, release() {} };
  if (Date.now() < nextAcquireAt) return { origin: serviceOrigin, available: false, reason: "The shared notification service is unavailable; retrying shortly.", release() {} };
  const server = createServer(async (req, res) => {
    setLocalPageHeaders(res);
    if (req.headers.host !== `127.0.0.1:${TEAM_NOTIFICATION_PORT}` || req.headers.origin && req.headers.origin !== serviceOrigin || req.headers["sec-fetch-site"] === "cross-site") {
      res.writeHead(403); res.end(); return;
    }
    const url = new URL(req.url, serviceOrigin);
    if (req.method === "GET" && url.pathname === "/.well-known/pi-chat-notification-v1" && /^[a-f0-9]{48}$/.test(url.searchParams.get("nonce") ?? "")) {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ version: 1, proof: mac(key, url.searchParams.get("nonce")) })); return;
    }
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(notificationHtml()); return;
    }
    if (req.method === "GET" && url.pathname === "/companion.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" }); res.end(await readWebAsset("team-notification-companion.js")); return;
    }
    if (req.method === "POST" && url.pathname === "/attach") {
      if (req.headers.origin !== serviceOrigin) { res.writeHead(403); res.end(); return; }
      let body = ""; for await (const part of req) { body += part; if (body.length > 4096) break; }
      try {
        const input = JSON.parse(body);
        if (!input || Object.keys(input).sort().join(",") !== "attachment,chatOrigin,ticket" ||
            typeof input.chatOrigin !== "string" || typeof input.attachment !== "string" || typeof input.ticket !== "string") throw new Error("Invalid attachment");
        const claims = await readTeamNotificationTicket(input.ticket, input.chatOrigin);
        if (!claims || claims.attachment !== input.attachment) throw new Error("Invalid attachment");
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(claims));
      } catch { res.writeHead(403); res.end(JSON.stringify({ error: "Invalid or expired notification attachment." })); }
      return;
    }
    res.writeHead(404); res.end();
  });
  server.requestTimeout = 3000;
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(TEAM_NOTIFICATION_PORT, "127.0.0.1", resolve); });
    localService = { server, refs: 1, handle: null };
    acquireDelay = 100; nextAcquireAt = 0;
    localService.handle = () => ({ origin: serviceOrigin, available: true, owned: true, release: releaseService });
    return localService.handle();
  } catch (error) {
    server.close();
    if (await answerChallenge(key).catch(() => false)) {
      acquireDelay = 100; nextAcquireAt = 0; remoteVerifiedUntil = Date.now() + 1000;
      return { origin: serviceOrigin, available: true, owned: false, release: () => {} };
    }
    nextAcquireAt = Date.now() + acquireDelay;
    acquireDelay = Math.min(acquireDelay * 2, 5000);
    return { origin: serviceOrigin, available: false, reason: "The shared notification address is occupied or unavailable.", release: () => {} };
  }
}
function releaseService() {
  if (!localService || --localService.refs > 0) return;
  const owned = localService; localService = undefined;
  owned.server.close(); owned.server.closeAllConnections();
}

/** Opaque, signed bootstrap tied to this exact chat origin and a fresh attachment. */
export async function createTeamNotificationBootstrap(origin, sessionId) {
  const key = await loadKey();
  const attachment = randomBytes(18).toString("hex");
  const preference = mac(key, `session-v1\0${sessionId}`);
  const expires = Date.now() + 60_000;
  const payload = Buffer.from(JSON.stringify({ v: 1, origin, preference, attachment, expires })).toString("base64url");
  return { origin: serviceOrigin, ticket: `${payload}.${mac(key, payload)}`, attachment, preference };
}
export async function readTeamNotificationTicket(ticket, expectedOrigin) {
  const key = await loadKey();
  if (typeof ticket !== "string" || ticket.length > 2048) return undefined;
  const [payload, signature, extra] = ticket.split(".");
  if (!payload || !signature || extra || !/^[a-f0-9]{64}$/.test(signature)) return undefined;
  const expected = Buffer.from(mac(key, payload));
  if (!timingSafeEqual(Buffer.from(signature), expected)) return undefined;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (data.v === 1 && data.origin === expectedOrigin && data.expires >= Date.now() && /^[a-f0-9]{36}$/.test(data.attachment) && /^[a-f0-9]{64}$/.test(data.preference)) return data;
  } catch {}
  return undefined;
}
export async function verifyTeamNotificationTicket(ticket, expectedOrigin) {
  return Boolean(await readTeamNotificationTicket(ticket, expectedOrigin));
}
