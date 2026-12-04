// Offline fixture for the real Teams approval view and HTTP routes. Never runs a test or applies a patch.
import { createTeamBrowserApproval } from "../src/team-browser-approval.ts";
import { startChatServer } from "../src/server.ts";

let revision = 1;
const binding = { taskId: "preview-task", round: 1, stage: "verify", pause: 1, candidateId: "demo-72ab19c" };
const checks = [
  { id: "custom-title", observe: "Reconnect a card with a custom title.", expected: 'The title stays "Fix login".', selection: { file: "test/chat-presence.test.mjs", name: "reconnect keeps a custom title" } },
  { id: "default-title", observe: "Reconnect a card without a title.", expected: 'The card displays "pi-chat".', selection: { file: "test/chat-presence.test.mjs", name: "reconnect falls back to the project name" } },
];
const patches = [
  "@@ Rebuild the chat card @@\n-  const title = projectName;\n+  const title = savedTitle?.trim() || projectName;\n",
  "@@ Reconnect behavior @@\n+  assert.equal(reconnectCard({ savedTitle: 'Fix login' }).title, 'Fix login');\n+  assert.equal(reconnectCard({ savedTitle: '' }).title, 'pi-chat');\n",
];
const plans = checks.map(({ selection }) => ({ executable: process.execPath,
  args: ["--import", "/preview/pi-chat/src/team-check-loader.mjs", "--test", "--test-timeout=30000", "--test-reporter=tap", `--test-name-pattern=^${selection.name}$`, selection.file] }));
const approval = createTeamBrowserApproval({ validate: async () => {}, execute: async () => {}, onChange: () => { revision++; } });
approval.stage({ verification: binding }, {
  worktree: "/preview/keep-chat-title", candidateId: binding.candidateId, round: binding.round,
  architectReasoning: "Reconnecting rebuilt the dashboard card with the project name, replacing a title the user set. This change keeps a saved title and uses the project name only as a fallback.",
  testLeadRationale: "The two exact assertions cover the saved title and fallback. They check card data, not browser rendering. This is a fixture; the shown tests will not run.",
  checks, truncated: false, diff: patches.join(""),
  changedFiles: [
    { path: "src/chat-presence.ts", status: "M", start: 0, end: patches[0].length },
    { path: "test/chat-presence.test.mjs", status: "M", start: patches[0].length, end: patches[0].length + patches[1].length },
  ],
}, plans);
const branch = [{ id: "preview", type: "message", message: { role: "assistant", content: "**Offline approval preview.** Open **Agents → Team → Review verification decision**. Read the diff and exact test invocation, then record an approval or decline. This preview never runs candidate code or applies anything. Restart the preview to try the other choice." } }];
const server = await startChatServer({ ttlMs: 8 * 60 * 60_000, closeTeamOnClose: false, chat: {
  team: { verificationApproval: approval, get pollState() { return { revision, active: true }; }, snapshot: () => ({ phase: "active", revision, taskId: binding.taskId, round: binding.round, maxRounds: 3, roles: [],
    brief: "Keep custom chat titles", mainChatManaged: true, acceptanceChecks: checks, verification: { status: "awaiting", binding } }) },
  getBranch: () => branch, isIdle: () => true, getSessionName: () => "Teams approval preview", getSessionId: () => "approval-preview",
} });
process.once("SIGINT", server.close);
process.once("SIGTERM", server.close);
console.log(server.url);
