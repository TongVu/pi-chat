import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { CHAT_BODY_LIMIT } from "./chat-attachments.ts";
import { createChatCatalog } from "./chat-catalog.ts";
import { HANDOFF_BODY_LIMIT } from "./chat-continuation.ts";
import { CHAT_NOTE_LIMIT } from "./chat-notes.ts";
import { createLiveChat } from "./live-chat.ts";
import { SIDE_CHAT_BODY_LIMIT } from "./side-chat.ts";
import { isLocalRequest, isSameOriginJson, setLocalPageHeaders } from "./loopback-http.ts";
import { renderMarkdown } from "./markdown.ts";
import { readWebAsset } from "./web-assets.ts";

const assets = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8", "tooltips.js"],
  "/chat/page.js": ["chat/page.js", "text/javascript; charset=utf-8"],
  "/chat/explorer.js": ["chat/explorer.js", "text/javascript; charset=utf-8"],
  "/chat/transcript.js": ["chat/transcript.js", "text/javascript; charset=utf-8"],
  "/chat/send.js": ["chat/send.js", "text/javascript; charset=utf-8"],
  "/chat/composer.js": ["chat/composer.js", "text/javascript; charset=utf-8"],
  "/chat/composer-controls.js": ["chat/composer-controls.js", "text/javascript; charset=utf-8"],
  "/chat/annotations.js": ["chat/annotations.js", "text/javascript; charset=utf-8"],
  "/chat/side-chat.js": ["chat/side-chat.js", "text/javascript; charset=utf-8"],
  "/chat/attachments.js": ["chat/attachments.js", "text/javascript; charset=utf-8"],
  "/chat/notes.js": ["chat/notes.js", "text/javascript; charset=utf-8"],
  "/chat/team.js": ["chat/team.js", "text/javascript; charset=utf-8"],
  "/chat/team-pets.js": ["chat/team-pets.js", "text/javascript; charset=utf-8"],
  "/chat/helpers.js": ["chat/helpers.js", "text/javascript; charset=utf-8"],
  "/chat/team-result-viewer.js": ["chat/team-result-viewer.js", "text/javascript; charset=utf-8"],
  "/chat/team-role-settings.js": ["chat/team-role-settings.js", "text/javascript; charset=utf-8"],
  "/chat/team.css": ["chat/team.css", "text/css; charset=utf-8"],
  "/chat/helpers.css": ["chat/helpers.css", "text/css; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8", "tooltips.css"],
  "/favicon.ico": ["favicon.ico", "image/x-icon"],
  "/logo.png": ["logo.png", "image/png"],
};
// Expose only the two browser builds, resolving them even if npm hoists the packages.
const browserModules = new Map([
  ["/node_modules/turndown/lib/turndown.browser.es.js", new URL("turndown.browser.es.js", import.meta.resolve("turndown"))],
  ["/node_modules/turndown-plugin-gfm/lib/turndown-plugin-gfm.es.js", new URL("turndown-plugin-gfm.es.js", import.meta.resolve("turndown-plugin-gfm"))],
]);
const NOTE_BODY_LIMIT = 256 * 1024;
const markdownCache = new Map();
function cachedMarkdown(source) {
  if (typeof source !== "string") return undefined;
  if (markdownCache.has(source)) return markdownCache.get(source);
  let rendered;
  try { rendered = renderMarkdown(source); } catch { /* Optional formatting must not hide the raw response. */ }
  if (markdownCache.size >= 512) markdownCache.delete(markdownCache.keys().next().value);
  markdownCache.set(source, rendered);
  return rendered;
}
function projectHelperMarkdown(snapshot) {
  for (const card of Object.values(snapshot.cards ?? {})) {
    if (typeof card.finding === "string") card.findingMarkdown = cachedMarkdown(card.finding);
  }
  return snapshot;
}
function projectTeamMarkdown(data) {
  if (!data || data.revision === undefined) return data;
  return {
    ...data,
    roles: data.roles?.map((role) => ({ ...role, reportMarkdown: cachedMarkdown(role.report) })),
    messages: data.messages?.map((message) => ({ ...message, ...(message.who === "Agent" ? { markdown: cachedMarkdown(message.text) } : {}) })),
  };
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("Request is too large."));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
    req.on("aborted", () => reject(new Error("Request cancelled.")));
  });
}

/** Loopback only; session operations are delegated to Pi, with no cookies or CORS. */
export async function startChatServer({ chat, onClose, isCurrent = () => true, ttlMs = 30 * 60_000, closeTeamOnClose = true }) {
  const live = createLiveChat(chat);
  const presence = chat.presence;
  const explorer = chat.explorer && createChatCatalog(chat.explorer, presence);
  const reopenCommand = "/chat";
  const token = randomBytes(32).toString("hex");
  const landing = `/?tab=${randomBytes(16).toString("hex")}`;
  let origin;
  let activityTimer;
  let expired = false;
  const browserConnections = new Set();
  let browserConnectedOnce = false;
  // Hidden tabs normally poll once a minute. Allow several missed polls without
  // holding the dashboard connection open for the full listener idle timeout.
  const presenceTtlMs = Math.min(ttlMs, 3 * 60_000);
  const presenceRenewalMs = Math.min(10_000, presenceTtlMs / 3);
  let presenceExpiresAt = 0;
  const publishActivity = () => {
    if (Date.now() < presenceExpiresAt) {
      return presence?.touch?.(presenceExpiresAt, { status: live.status(), tab: origin + landing });
    }
  };
  const startActivityTimer = () => {
    if (!presence?.touch || activityTimer) return;
    activityTimer = setInterval(() => {
      if (browserConnections.size && isCurrent()) void publishActivity();
      else if (!isCurrent()) close();
    }, 1000);
    activityTimer.unref();
  };
  const server = createServer(async (req, res) => {
    setLocalPageHeaders(res, { embeddedImages: true });
    const reply = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };
    try {
      if (!isLocalRequest(req.headers, origin)) {
        reply(403, { error: "Only this local chat page may connect." });
        return;
      }
      const checkCurrent = () => {
        if (!expired && isCurrent()) return true;
        reply(410, { error: `This browser page expired or its Pi session/branch changed. Run ${reopenCommand} again.` });
        return false;
      };
      if (!checkCurrent()) return;
      const browserModule = browserModules.get(req.url);
      if (req.method === "GET" && browserModule) {
        const data = await readFile(browserModule);
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
        res.end(data);
        return;
      }
      const asset = Object.hasOwn(assets, req.url) ? assets[req.url] : req.url === landing ? assets["/"] : undefined;
      if (req.method === "GET" && asset) {
        const [file, type, prefix] = asset;
        const data = await readWebAsset(file, prefix);
        res.writeHead(200, { "Content-Type": type });
        res.end(data);
        return;
      }
      const current = () => !expired && isCurrent();
      // The fresh Pi process has its own launch capability, not either browser token.
      if (chat.continuation && req.method === "POST" && req.url === "/api/continuation/bridge") {
        const launchId = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? "")?.[1];
        if (!launchId || !isSameOriginJson(req.headers, origin)) return reply(403, { error: "Continuation launch unavailable." });
        try {
          const body = JSON.parse((await readBody(req, HANDOFF_BODY_LIMIT)).toString("utf8"));
          if (!checkCurrent()) return;
          const result = await chat.continuation.bridge(launchId, body, current);
          if (checkCurrent()) return reply(result ? 200 : 403, result ?? { error: "Continuation launch unavailable." });
        } catch { return reply(400, { error: "Could not verify the fresh Pi session." }); }
        return;
      }
      if (req.headers.authorization !== `Bearer ${token}`) {
        reply(401, { error: "Missing or invalid chat token. Reopen from Pi." });
        return;
      }
      const url = new URL(req.url, origin);
      if (req.method === "GET" && url.pathname === "/api/connection") {
        timer.refresh();
        const connection = res;
        browserConnectedOnce = true;
        browserConnections.add(connection);
        const now = Date.now();
        if (!presenceExpiresAt || now >= presenceExpiresAt - presenceTtlMs + presenceRenewalMs) {
          presenceExpiresAt = now + presenceTtlMs;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive" });
        res.write(": connected\n\n");
        void publishActivity();
        startActivityTimer();
        const heartbeat = setInterval(() => {
          if (!res.destroyed) res.write(": heartbeat\n\n");
        }, 15_000);
        heartbeat.unref();
        res.once("close", () => {
          clearInterval(heartbeat);
          browserConnections.delete(connection);
          if (!browserConnections.size) {
            clearInterval(activityTimer);
            activityTimer = undefined;
            presenceExpiresAt = 0;
            void presence?.disconnect?.();
          }
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/related-chats" && explorer) {
        const data = await explorer.related(url.searchParams.get("id"), live.status, () => chat.team?.dashboardStatus);
        if (checkCurrent()) reply(data ? 200 : 404, data ?? { error: "This related chat is no longer available." });
        return;
      }
      if (chat.continuation && url.pathname === "/api/continuation") {
        if (req.method === "GET") {
          const data = await chat.continuation.context(url.searchParams.get("id"));
          if (checkCurrent()) reply(200, data);
          return;
        }
        if (req.method === "POST") {
          if (!isSameOriginJson(req.headers, origin)) return reply(403, { error: "Expected a same-origin JSON request." });
          let body;
          try { body = JSON.parse((await readBody(req, HANDOFF_BODY_LIMIT)).toString("utf8")); }
          catch { return reply(400, { error: "Expected a valid continuation request (text up to 32 KiB)." }); }
          if (!checkCurrent()) return;
          const result = await chat.continuation.action(body, origin, current);
          if (checkCurrent()) reply(200, result);
          return;
        }
      }
      if (url.pathname === "/api/continuation/draft" && ["GET", "POST"].includes(req.method)) {
        if (req.method === "POST") {
          if (!isSameOriginJson(req.headers, origin)) return reply(403, { error: "Expected a same-origin JSON request." });
          const body = JSON.parse((await readBody(req, 4096)).toString("utf8"));
          if (!body || Array.isArray(body) || typeof body !== "object" || Object.keys(body).length) return reply(400, { error: "Draft acknowledgement does not accept a target." });
        }
        const destination = chat.continuationDestination;
        if (!checkCurrent()) return;
        if (!destination || destination.id !== chat.getSessionId?.()) return reply(200, { state: "unavailable" });
        const result = req.method === "GET" ? await destination.getDraft() : await destination.acknowledge();
        if (checkCurrent()) reply(200, result);
        return;
      }
      if (chat.helpers && url.pathname === "/api/helpers") {
        if (req.method === "GET") {
          reply(200, projectHelperMarkdown(chat.helpers.snapshot()));
          return;
        }
        if (req.method === "POST") {
          if (!isSameOriginJson(req.headers, origin)) return reply(403, { error: "Expected a same-origin JSON request." });
          const body = JSON.parse((await readBody(req, 4096)).toString("utf8"));
          if (!checkCurrent()) return;
          if (body?.action === "toggle" && typeof body.enabled === "boolean" && Object.keys(body).sort().join(",") === "action,enabled") chat.helpers.setEnabled(body.enabled);
          else if (body?.action === "profile" && Object.keys(body).sort().join(",") === "action,effort,id,model") chat.helpers.updateProfile(body.id, { model: body.model, effort: body.effort });
          else if (body?.action === "stop" && typeof body.requestId === "string" && Object.keys(body).sort().join(",") === "action,requestId") {
            const stopped = chat.helpers.stop(body.requestId);
            reply(200, { ...projectHelperMarkdown(chat.helpers.snapshot()), stopAccepted: stopped });
            return;
          }
          else throw new Error("Unknown helpers action.");
          reply(200, projectHelperMarkdown(chat.helpers.snapshot()));
          return;
        }
      }
      if (chat.team && url.pathname === "/api/team/verification-approval") {
        if (req.method === "GET") {
          const requestId = url.searchParams.get("requestId");
          if (!requestId || !chat.team.verificationApproval) return reply(404, { error: "No pending Teams review is available." });
          const packet = await chat.team.verificationApproval.packet(requestId);
          if (!checkCurrent()) return;
          reply(200, packet && { ...packet,
            architectReasoningMarkdown: cachedMarkdown(packet.architectReasoning),
            testLeadRationaleMarkdown: cachedMarkdown(packet.testLeadRationale),
          });
          return;
        }
        if (req.method === "POST") {
          if (!isSameOriginJson(req.headers, origin)) return reply(403, { error: "Expected a same-origin JSON request." });
          const body = JSON.parse((await readBody(req, 4096)).toString("utf8"));
          if (!checkCurrent()) return;
          if (!body || Object.keys(body).sort().join(",") !== "decision,requestId" || typeof body.requestId !== "string" ||
              !["approve", "decline"].includes(body.decision) || !chat.team.verificationApproval) {
            throw new Error("Submit only a request ID and an approve or decline decision.");
          }
          const receipt = chat.team.verificationApproval.decide(body.requestId, body.decision);
          reply(200, { requestId: body.requestId, receipt });
          return;
        }
      }
      if (chat.team && url.pathname === "/api/team") {
        if (req.method === "GET") {
          const role = url.searchParams.get("role") ?? undefined;
          const current = chat.team.snapshot(role);
          const unchanged = url.searchParams.get("revision") === String(current.revision);
          const snapshot = unchanged ? { revision: current.revision } : projectTeamMarkdown(current);
          if (!checkCurrent()) return;
          reply(200, { ...snapshot, autoDelegate: chat.teamDelegation?.get(), verificationApproval: chat.team.verificationApproval?.snapshot() });
          return;
        }
        if (req.method === "POST") {
          if (!isSameOriginJson(req.headers, origin)) return reply(403, { error: "Expected a same-origin JSON request." });
          const body = JSON.parse((await readBody(req, 4096)).toString("utf8"));
          if (!checkCurrent()) return;
          if (body?.action === "auto-delegate") {
            if (!chat.teamDelegation || typeof body.enabled !== "boolean" || Object.keys(body).length !== 2) {
              throw new Error("Choose whether to auto-delegate to Teams.");
            }
            chat.teamDelegation.set(body.enabled);
            reply(200, { autoDelegate: chat.teamDelegation.get() });
            return;
          }
          if (body?.action === "apply") {
            const snapshot = chat.team.snapshot();
            // This predicate is also called after awaits immediately before Git writes. It must
            // never send a response; the request handler owns the single rejection response.
            const teamCurrent = () => !expired && isCurrent() && (chat.isTeamApplyCurrent?.() ?? true);
            if (Object.keys(body).sort().join(",") !== "action,applyToken,round,taskId" || body.round !== snapshot.round || body.taskId !== snapshot.taskId ||
                !teamCurrent() || !chat.team.validateApplyToken(body.applyToken)) {
              throw new Error("This apply confirmation is stale or no longer available. Review the current team result.");
            }
            // No await between token validation and finish: finish acquires its phase lock synchronously.
            await chat.team.finish("apply", chat.getCwd(), teamCurrent);
            if (checkCurrent()) reply(200, { ok: true });
            return;
          }
          if (body?.action === "cancel-start") {
            const snapshot = chat.team.snapshot();
            if (Object.keys(body).sort().join(",") !== "action,attemptGeneration" || body.attemptGeneration !== snapshot.taskGeneration) {
              throw new Error("This Teams preparation is stale. Refresh Teams before cancelling.");
            }
            chat.team.cancelStart(body.attemptGeneration);
            reply(200, chat.team.snapshot());
            return;
          }
          if (body?.action === "settings") {
            if (typeof body.role !== "string" || !body.settings || typeof body.settings !== "object" || Array.isArray(body.settings)) throw new Error("Choose a role, model, and thinking effort.");
            const snapshot = chat.team.updateSettings(body.role, body.settings);
            reply(200, snapshot);
            return;
          }
          else if (body?.action === "stop") {
            const snapshot = chat.team.snapshot();
            const actionCurrent = () => !expired && isCurrent() && (chat.isTeamActionCurrent?.() ?? true);
            if (Object.keys(body).sort().join(",") !== "action,taskId" || body.taskId !== snapshot.taskId ||
                snapshot.phase !== "active" || !actionCurrent()) {
              throw new Error("Discard unfinished work only from its originating Main chat branch. Reviewed results must be discarded explicitly in Main chat.");
            }
            chat.team.verificationApproval?.invalidate();
            await chat.team.discardUnfinished(body.taskId, actionCurrent);
            if (!checkCurrent()) return;
          }
          else throw new Error("Unknown team action.");
          reply(202, { ok: true });
          return;
        }
      }
      if (live && req.method === "GET" && url.pathname === "/api/note") {
        const note = await live.readNote();
        if (checkCurrent()) reply(200, note);
        return;
      }
      if (live && req.method === "GET" && url.pathname === "/api/activity") {
        const sessions = await presence?.list() ?? [];
        explorer?.noteActive(sessions);
        if (checkCurrent()) reply(200, { sessions });
        return;
      }
      if (explorer && req.method === "GET" && url.pathname === "/api/sessions") {
        const data = await explorer.list();
        if (checkCurrent()) reply(200, data);
        return;
      }
      if (explorer && req.method === "GET" && url.pathname === "/api/session/resume") {
        const command = explorer.resumeCommand(url.searchParams.get("id"));
        reply(command ? 200 : 404, command ? { command } : { error: "Resume command unavailable. Refresh the explorer." });
        return;
      }
      if (explorer && req.method === "GET" && url.pathname === "/api/session") {
        const data = await explorer.transcript(url.searchParams.get("id"));
        if (checkCurrent()) reply(data ? 200 : 404, data ?? { error: "Saved session not found. Refresh the explorer." });
        return;
      }
      if (live && req.method === "GET" && url.pathname === "/api/image") {
        const id = url.searchParams.get("id");
        const index = url.searchParams.get("index");
        const session = url.searchParams.get("session");
        const image = session === null ? live.image(id, index) : await explorer?.image(session, id, index);
        if (!checkCurrent()) return;
        if (!image) reply(404, { error: "Image unavailable." });
        else {
          res.writeHead(200, { "Content-Type": image.mimeType });
          res.end(image.bytes);
        }
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/response") {
        timer.refresh(); // An authenticated poll keeps a chat alive.
        if (browserConnections.size) {
          const now = Date.now();
          if (!presenceExpiresAt || now >= presenceExpiresAt - presenceTtlMs + presenceRenewalMs) {
            presenceExpiresAt = now + presenceTtlMs;
          }
          // Publish Pi status changes without renewing browser presence.
          startActivityTimer();
          await publishActivity();
        }
        if (checkCurrent()) live.read(url.searchParams.get("after"), reply);
        return;
      }
      if (req.method === "POST" && req.url === "/api/side-chat") {
        if (!isSameOriginJson(req.headers, origin)) return reply(403, { error: "Expected a same-origin JSON request." });
        if (!live.sideChat) return reply(501, { error: "Side chat is unavailable for this chat." });
        let raw;
        try { raw = await readBody(req, SIDE_CHAT_BODY_LIMIT); }
        catch (error) {
          if (error instanceof Error && error.message === "Request is too large.") return reply(413, { error: "Side chat requests are limited to 80 KiB." });
          throw error;
        }
        let body;
        try { body = JSON.parse(raw.toString("utf8")); }
        catch { return reply(400, { error: "Expected a valid side chat JSON request." }); }
        if (checkCurrent()) {
          timer.refresh();
          // A dropped browser connection is ambiguous delivery, not cancellation.
          await live.sideChat.send(body, (status, result) => {
            if (!res.destroyed) reply(status, result);
          }, current);
        }
        return;
      }
      const modelSettings = req.url === "/api/session/model";
      if (req.method === "GET" && modelSettings) {
        await live.modelSettings(reply, checkCurrent);
        return;
      }
      const disconnect = live && req.url === "/api/close";
      const renameSession = live && req.url === "/api/session/name";
      const compactSession = live && req.url === "/api/session/compact";
      const stopReply = req.url === "/api/chat/stop";
      const localAction = req.url === "/api/session/focus-terminal" ? { name: "Switch to Terminal", run: chat.focusTerminal }
        : req.url === "/api/dashboard/open" ? { name: "Open dashboard", run: chat.openDashboard && (() => chat.openDashboard(req.headers["user-agent"] ?? "")) } : undefined;
      const renderNote = live && req.url === "/api/markdown";
      const saveNote = live && req.url === "/api/note";
      const saveNoteAttachments = live && req.url === "/api/note/attachments";
      const openSession = explorer && req.url === "/api/session/open";
      const cloneSession = explorer && req.url === "/api/session/clone";
      const branchSession = req.url === "/api/session/branch";
      if (req.method === "POST" && (branchSession || disconnect || renameSession || compactSession || stopReply || modelSettings || localAction || renderNote || saveNote || saveNoteAttachments || openSession || cloneSession || req.url === "/api/chat")) {
        if (!isSameOriginJson(req.headers, origin)) {
          reply(403, { error: "Expected a same-origin JSON request." });
          return;
        }
        if (disconnect) {
          const raw = await readBody(req, NOTE_BODY_LIMIT);
          const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
          if (body?.markdown !== undefined) {
            if (!checkCurrent()) return;
            await live.saveNote(body.markdown);
            if (!checkCurrent()) return;
          }
          // Browser presence is tied to /api/connection's socket, not this
          // best-effort unload request. Saving a note must not terminate Pi.
          reply(200, { ok: true });
          return;
        }
        const raw = await readBody(req, renderNote || saveNote ? NOTE_BODY_LIMIT : openSession || renameSession || compactSession || stopReply || modelSettings || localAction || cloneSession || branchSession ? 4096 : CHAT_BODY_LIMIT);
        const body = JSON.parse(raw.toString("utf8"));
        if (modelSettings) {
          if (!body || typeof body !== "object" || Object.keys(body).length !== 1 ||
              ![body.model, body.effort].some((value) => typeof value === "string" && value.length > 0)) {
            throw new Error("Choose a model or thinking effort.");
          }
          if (checkCurrent()) await live.modelSettings(reply, checkCurrent, body);
          return;
        }
        if (stopReply) {
          if (!body || typeof body.requestId !== "string" || !/^[a-f0-9-]{36}$/.test(body.requestId) || Object.keys(body).length !== 1) {
            throw new Error("Invalid stop request.");
          }
          if (checkCurrent()) live.stop(body.requestId, reply);
          return;
        }
        if (compactSession) {
          if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) {
            throw new Error("Compact chat does not accept a target.");
          }
          if (checkCurrent() && await live.compact(reply) && checkCurrent()) reply(200, { ok: true });
          return;
        }
        if (localAction) {
          if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length) {
            throw new Error(`${localAction.name} does not accept a target.`);
          }
          if (!checkCurrent()) return;
          if (!localAction.run) {
            reply(501, { error: `${localAction.name} is unavailable for this chat.` });
            return;
          }
          await localAction.run();
          if (checkCurrent()) reply(200, { ok: true });
          return;
        }
        if (saveNote) {
          if (!checkCurrent()) return;
          await live.saveNote(body?.markdown);
          if (checkCurrent()) reply(200, { ok: true });
          return;
        }
        if (saveNoteAttachments) {
          if (!checkCurrent()) return;
          await live.saveNoteAttachments(body?.attachments);
          if (checkCurrent()) reply(200, { ok: true });
          return;
        }
        if (renderNote) {
          if (typeof body?.markdown !== "string" || body.markdown.length > CHAT_NOTE_LIMIT) throw new Error(`Markdown notes must be ${CHAT_NOTE_LIMIT.toLocaleString()} characters or less.`);
          if (checkCurrent()) reply(200, renderMarkdown(body.markdown));
          return;
        }
        if (renameSession) {
          if (checkCurrent()) live.rename(body?.name, reply);
          return;
        }
        if (openSession) {
          if (checkCurrent()) await explorer.open(body?.id, reply, checkCurrent);
          return;
        }
        if (cloneSession) {
          if (checkCurrent()) await explorer.cloneSession(body?.id, reply, checkCurrent);
          return;
        }
        if (branchSession) {
          if (checkCurrent()) await live.branch(body, (status, result) => {
            if (status === 200 || status === 202) explorer?.invalidate();
            reply(status, result);
          }, checkCurrent);
          return;
        }
        if (raw.length > CHAT_BODY_LIMIT) throw new Error("Request is too large.");
        // Check again after awaiting the request body; Pi may have changed sessions.
        if (expired || !isCurrent()) {
          reply(410, { error: `Pi session/branch changed. Run ${reopenCommand} again.` });
          return;
        }
        await live.send(body, reply, () => !expired && isCurrent());
        return;
      }
      reply(404, { error: "Not found." });
    } catch (error) {
      reply(400, { error: error instanceof Error ? error.message : "Request failed." });
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  const close = () => {
    if (expired) return;
    expired = true;
    clearTimeout(timer);
    clearInterval(activityTimer);
    live.sideChat?.close();
    server.close();
    server.closeAllConnections();
    void presence?.close();
    chat.continuation?.close();
    if (closeTeamOnClose) chat.team?.close();
    onClose?.();
  };
  const timer = setTimeout(close, ttlMs);
  timer.unref();
  // Protect a newly issued link briefly while the browser launches and starts polling.
  const launchDeadline = Date.now() + Math.min(ttlMs, 15_000);
  return {
    url: `${origin}${landing}#${token}`,
    hasActiveBrowserLink: () => !expired && isCurrent() && (browserConnections.size > 0 || (!browserConnectedOnce && Date.now() < launchDeadline)),
    close,
  };
}
