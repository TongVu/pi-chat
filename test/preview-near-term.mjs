// Run from this workspace: node test/preview-near-term.mjs
// Real loopback handlers and browser assets; no Pi, model, or Git operations.
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChatPresence } from "../src/chat-presence.ts";
import { startDashboard } from "../src/dashboard.ts";
import { startChatServer } from "../src/server.ts";

const base = await mkdtemp(join(tmpdir(), "pi-chat-refactor-preview-"));
const project = join(base, "Studio"), other = join(base, "Notes"), destination = join(base, "Fork here");
const presenceDir = join(base, "live");
const saved = (id, name, cwd, age) => ({ id, name, cwd, path: join(base, `${id}.jsonl`), modified: new Date(Date.now() - age) });
const chats = [saved("main", "Teams preview chat", project, 0), saved("design", "Shelf: design notes", project, 60_000),
  saved("review", "Shelf: request review", other, 120_000)];
const presence = createChatPresence(() => presenceDir, () => ({ id: chats[0].id, cwd: project, name: chats[0].name }));
let state = { phase: "idle", canStart: true, taskGeneration: 0, round: 0, maxRounds: 3, revision: 0, roles: [] };
let timer;
const update = (changes) => { state = { ...state, ...changes, revision: state.revision + 1 }; };
const team = {
  get pollState() { return { revision: state.revision, active: ["starting", "active"].includes(state.phase) }; },
  snapshot: () => state,
  start(brief, attachments = [], feedback = false) {
    console.log(`[mock Teams ${feedback ? "feedback" : "start"}] ${attachments.length} attachment(s)`);
    if (!feedback) {
      update({ phase: "starting", issue: "", canStart: false, taskGeneration: state.taskGeneration + 1 });
      if (state.taskGeneration === 1) {
        timer = setTimeout(() => update({ phase: "idle", canStart: true, issue: "Preview: workspace preparation failed. Retry with your draft and files." }), 1200);
        return;
      }
    }
    clearTimeout(timer);
    const accept = () => {
      update({ phase: "active", taskId: "preview-task", round: state.round + 1, result: undefined,
        ...(feedback ? { feedback: brief } : { brief }) });
      timer = setTimeout(() => update({ phase: "done", result: { files: "", diff: "", changedFiles: [] } }), 1500);
    };
    if (feedback) accept();
    else timer = setTimeout(accept, 1200);
  },
  cancelStart() {
    clearTimeout(timer);
    update({ phase: "idle", canStart: true });
  },
  close() { clearTimeout(timer); },
};
let dashboard, chat;
async function close() {
  await dashboard?.close();
  chat?.close();
  await presence.close();
  await rm(base, { recursive: true, force: true });
}
try {
  await Promise.all([project, other, destination].map((dir) => mkdir(dir)));
  dashboard = await startDashboard({
    list: async () => chats, project, presenceDir, ownerDir: join(base, "owners"), bookmarkDir: join(base, "bookmarks"),
    readQuota: async () => undefined, canFocus: () => false,
    createChat: async (cwd) => { console.log(`[mock Create] ${cwd}`); },
    forkChat: async ({ id, cwd }) => { console.log(`[mock Fork] ${id} → ${cwd}`); },
  });
  chat = await startChatServer({ chat: {
    team, presence, getSessionId: () => chats[0].id, getSessionName: () => chats[0].name,
    getBranch: () => [], isIdle: () => true,
    onSend: async () => { throw new Error("Main submissions are disabled in this preview."); },
  } });
} catch (error) {
  await close();
  throw error;
}
console.log(`Dashboard: ${dashboard.url}`);
console.log(`Chat / Teams: ${chat.url}`);
console.log(`Fork retry destination (not a suggested project): ${destination}`);
console.log("Dashboard: open Chat first to make its shared fixture Ready, then switch views, status filters and layouts. Create in Studio; fork a shelf session first to a missing absolute path and then to the printed destination.");
console.log("Teams: leave a draft in Main; start Teams with text and a disposable attachment. First preparation fails; retry, then open View team result and Send feedback. The mock feedback log should show 0 attachments. Main draft should remain unchanged.");
console.log("No terminal or Pi is started despite the standard Dashboard notices. Do not run any displayed commands. No Apply is offered. Ctrl-C removes the fixture.");
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void close());
