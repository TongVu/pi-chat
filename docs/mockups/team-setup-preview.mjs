// Run from the repository root: node docs/mockups/team-setup-preview.mjs
// Exercise the real page, team runner, and Git diff with offline workers in a temporary repo.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAgentTeam, prepareTeamWorkspace } from "../../src/agent-team.ts";
import { saveChatAttachments } from "../../src/chat-attachments.ts";
import { startChatServer } from "../../src/server.ts";

const scratch = await mkdtemp(join(tmpdir(), "pi-chat-team-preview-"));
const repo = join(scratch, "fixture");
await mkdir(repo);
const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repo, ...args], { stdio: "pipe" });
git("init");
await writeFile(join(repo, "api.js"), 'export const status = { label: "Not started", round: 0 };\n');
git("add", "api.js");
git("-c", "user.name=Preview", "-c", "user.email=preview@example.invalid", "commit", "-m", "chore: seed preview fixture");
const branch = [];
const addMessage = (role, content) => branch.push({ id: `preview-${branch.length + 1}`, type: "message", message: { role, content } });
addMessage("assistant", "**Teams preview · simulated workers.** Open **Teams** in the Main chat composer. The roster stays on the right; **Context** shows the brief, Test Lead checks, and planned changes if you opted into Product Owner shaping. No model requests or changes to your repository.");
const fixtureCheck = { id: "status-source", observe: "Read the fixture’s API and view source.", expected: "The API exports Ready and the view uses both status.label and status.round from that API." };
const team = createAgentTeam({
  captureBlocker: () => (blocker) => {
    addMessage("assistant", blocker.verification?.status === "awaiting"
      ? "The fixture awaits verification. Type **Verify preview candidate** to check the two fixture files without executing their code."
      : "The simulated team is blocked. Check Teams Context; in the live app Main would investigate or ask for direction.");
    return true;
  },
  captureHandoff: () => () => { addMessage("assistant", "The simulated team finished. **View team result** in the sidebar to inspect the combined changes. Type exactly **Discard team result** to retain this fixture workspace and start another task, or use sidebar Apply to apply only to the disposable fixture checkout."); return true; },
  modelChoices: [
    { key: "openai/gpt-6.2-astra", label: "GPT-6.2 Astra (openai)", efforts: ["low", "medium", "high", "xhigh", "max"] },
    { key: "openai/gpt-6.2-sol", label: "GPT-6.2 Sol (openai)", efforts: ["low", "medium", "high", "xhigh", "max"] },
    { key: "openai/gpt-6-luna", label: "GPT-6 Luna (openai)", efforts: ["low", "medium", "high", "xhigh"] },
  ],
  prepare: async ({ workspace }) => workspace ?? prepareTeamWorkspace(repo, scratch),
  saveAttachments: (items) => saveChatAttachments(scratch, "preview", items),
  openWorker: async ({ cwd, writable }) => {
    let listener, round = 0;
    const controller = new AbortController();
    const abort = async () => { controller.abort(); };
    return {
      subscribe(fn) { listener = fn; return () => { listener = undefined; }; },
      abort,
      dispose: () => { void abort(); },
      async prompt(text, { images = [] } = {}) {
        const role = text.match(/^You are the (.+?) in a Pi Chat team\./)?.[1] ?? "Role";
        const files = (text.match(/^(?:--- )?Attached file:/gm) ?? []).length;
        await delay(600, undefined, { signal: controller.signal });
        if (writable && role === "Backend implementer") {
          round++;
          await writeFile(join(cwd, "api.js"), `export const status = { label: "Ready", round: ${round} };\n`);
        }
        if (writable && role === "Frontend implementer") {
          const api = await readFile(join(cwd, "api.js"), "utf8");
          const currentRound = api.match(/round: (\d+)/)?.[1];
          await writeFile(join(cwd, "view.js"), `import { status } from "./api.js";\n\n// Updated after reading the backend in round ${currentRound}.\nexport const renderStatus = () => \`\${status.label} · round \${status.round}\`;\n`);
        }
        const report = `${role}: simulated handoff. Received ${files} text file(s) and ${images.length} image(s) this turn.`;
        const plannedChanges = role === "Product owner" ? ["Show the **status label** and round number together in the preview."] : undefined;
        const acceptanceChecks = role === "Test Lead" ? [fixtureCheck] : undefined;
        listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify({ status: "done", report, plannedChanges, acceptanceChecks }) }] } });
      },
    };
  },
});
const cleanup = () => { void rm(scratch, { recursive: true, force: true }); };
const server = await startChatServer({
  ttlMs: 8 * 60 * 60_000,
  onClose: cleanup,
  chat: {
    team,
    getBranch: () => branch,
    isIdle: () => true,
    getSessionName: () => "Teams preview",
    getSessionId: () => "preview",
    getCwd: () => repo,
    isTeamApplyCurrent: () => true,
    isTeamActionCurrent: () => true,
    onSend: async (prompt) => {
      addMessage("user", prompt);
      const command = prompt.trim().toLowerCase();
      if (command === "verify preview candidate") {
        const { verification, workspace } = team.snapshot();
        if (verification?.status !== "awaiting" || !workspace) {
          addMessage("assistant", "There is no current fixture awaiting verification.");
          return;
        }
        let observation;
        try {
          const [api, view] = await Promise.all(["api.js", "view.js"].map((file) => readFile(join(workspace.cwd, file), "utf8")));
          const pass = api.includes('export const status = { label: "Ready"') && view.includes('import { status } from "./api.js"') &&
            view.includes("${status.label} · round ${status.round}");
          observation = { status: pass ? "pass" : "fail", details: pass
            ? "Read both fixture source files: the API exports Ready, and the view references its label and round. No runtime or browser test."
            : "Read both fixture source files: the expected export, import, or label/round reference was missing." };
        } catch {
          observation = { status: "not run", details: "Could not read both fixture source files." };
        }
        try {
          await team.submitEvidence(verification.binding, [{ id: fixtureCheck.id, ...observation }], () => true);
        } catch (error) {
          addMessage("assistant", `Could not record fixture verification: ${error.message}`);
        }
        return;
      }
      if (command === "discard team result" && team.snapshot().phase === "done") {
        await team.finish("discard", repo, () => true);
        addMessage("assistant", "Discarded. The simulated workspace is retained. Click **New task** in Teams to begin another task in a separate temporary worktree.");
        return;
      }
      if (command === "apply team result" && team.snapshot().phase === "done") {
        try {
          await team.finish("apply", repo, () => true);
          addMessage("assistant", "Applied only to the disposable preview fixture checkout (not your project). The checkout is now dirty; clean the fixture before another task can start.");
        } catch (error) {
          addMessage("assistant", `Fixture-only apply failed: ${error.message}`);
        }
        return;
      }
      addMessage("assistant", "This message stayed in Main chat. This offline preview doesn’t contact Pi or the team.");
    },
    noteStore: { read: async () => "", readAttachments: async () => [], write: async () => {} },
  },
});
process.once("SIGINT", server.close);
process.once("SIGTERM", server.close);
console.log(server.url);
