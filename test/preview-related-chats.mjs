// Run: node test/preview-related-chats.mjs
// Paste SOURCE into an isolated Safari context. Open Related chats, choose Continue in
// new chat, and paste a fictional handoff. Paste the printed DESTINATION URL into a
// second tab; its browser must install the draft before the link appears. Open dashboard
// prints DASHBOARD separately. The preview never opens a browser or calls a provider.
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createContinuationSource, joinContinuation, listContinuationEdges, persistEmptyContinuation } from "../src/chat-continuation.ts";
import { createChatPresence, listLiveChats, listTeamStatuses, createTeamPresence } from "../src/chat-presence.ts";
import { readPiSession } from "../src/session-explorer.ts";
import { startChatServer } from "../src/server.ts";
import { startDashboard } from "../src/dashboard.ts";
import { listOwnedSessions } from "../src/session-owner.ts";

const directory = await mkdtemp(join(await realpath(tmpdir()), "pi-related-preview-"));
const main = join(directory, "Compass Studio");
await mkdir(main);
const sessions = join(directory, "sessions");
await mkdir(sessions, { recursive: true });
const presenceDir = join(directory, "presence");
const ownerDir = join(directory, "owners");
const root = join(directory, "continuations");
const selected = SessionManager.create(main, sessions);
const decoy = SessionManager.create(main, sessions);
const persist = (manager, name) => {
  persistEmptyContinuation(manager);
  manager.appendSessionInfo(name);
};
persist(selected, "Compass Studio · Original");
selected.appendMessage({ role: "user", content: "Draft a short handoff for the next chat.", timestamp: Date.now() });
selected.appendMessage({ role: "assistant", content: [{ type: "text", text: "Continue the fictional Compass Studio project. Inspect the violet compass labels. The earlier Teams run is blocked; leave it untouched." }], stopReason: "stop", timestamp: Date.now(), provider: "preview", model: "fictional", api: "openai-completions", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
persist(decoy, "Compass Studio · Unrelated");
const row = (manager) => ({ id: manager.getSessionId(), cwd: main, name: manager.getSessionName(), path: manager.getSessionFile(), sessionDir: manager.getSessionDir() });
const list = () => SessionManager.listAll(sessions);
const teamPresence = createTeamPresence(() => presenceDir, () => row(selected));
await teamPresence.touch("blocked", 8 * 60 * 60_000);
const listeners = [];
let dashboard;
const openDashboard = async () => {
  dashboard ??= await startDashboard({ list, project: main, presenceDir, ownerDir, bookmarkDir: join(directory, "bookmarks"), readQuota: async () => undefined });
  console.log(`DASHBOARD ${dashboard.url}`);
};
async function listen(manager, destination) {
  const original = manager === selected;
  const continuation = createContinuationSource({ root, current: () => row(manager), ttlMs: 4 * 60_000,
    project: async () => ({ directory: main, projectKey: "fictional-preview-project" }),
    launch: async (cwd, launchId, store) => {
      const next = SessionManager.create(cwd, store);
      const binding = await joinContinuation(root, launchId, next.getCwd(), next.getSessionDir(), () => {
        persist(next, "Compass Studio · Follow-up");
        return row(next);
      });
      const opened = await listen(next, binding);
      console.log(`DESTINATION ${opened.url}`);
    },
  });
  const listener = await startChatServer({ ttlMs: 8 * 60 * 60_000, closeTeamOnClose: false, chat: {
    isIdle: () => true, getBranch: () => manager.getBranch(), getSessionId: () => manager.getSessionId(),
    getSessionName: () => manager.getSessionName(), getCwd: () => main, openDashboard,
    continuation, continuationDestination: destination,
    team: original ? { dashboardStatus: "blocked", pollState: { revision: 1, active: true }, snapshot: () => ({
      revision: 1, taskId: "fictional-compass", taskGeneration: 1, round: 1, phase: "active", canStart: false,
      brief: "Inspect the violet compass labels", roles: [], messages: [],
    }) } : undefined,
    presence: createChatPresence(() => presenceDir, () => ({ id: manager.getSessionId(), cwd: main, name: manager.getSessionName() })),
    explorer: { current: () => row(manager), list, read: readPiSession, related: {
      edges: (id) => listContinuationEdges(root, id), peers: () => listLiveChats(presenceDir),
      owners: () => listOwnedSessions(ownerDir), teams: () => listTeamStatuses(presenceDir),
    } },
  } });
  listeners.push(listener);
  return listener;
}
const source = await listen(selected);
async function stop() {
  for (const listener of listeners) listener.close();
  await dashboard?.close();
  await teamPresence.close();
  await rm(directory, { recursive: true, force: true });
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
console.log(`SOURCE ${source.url}`);
