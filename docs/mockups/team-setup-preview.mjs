// Run from the repository root: node docs/mockups/team-setup-preview.mjs
// Exercise the real page, team runner, and Git diff with offline workers in a temporary repo.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAgentTeam, prepareTeamWorkspace } from "../../src/agent-team.ts";
import { saveChatAttachments } from "../../src/chat-attachments.ts";
import { createHelpers } from "../../src/helpers.ts";
import { startChatServer } from "../../src/server.ts";
import { executeTeamTest, prepareTeamTest } from "../../src/team-checks.ts";

const scratch = await mkdtemp(join(tmpdir(), "pi-chat-team-preview-"));
const repo = join(scratch, "fixture");
await mkdir(repo);
const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repo, ...args], { stdio: "pipe" });
git("init");
await writeFile(join(repo, "api.js"), 'export const status = { label: "Not started", round: 0 };\n');
await writeFile(join(repo, "package.json"), '{"type":"module"}\n');
git("add", "api.js", "package.json");
git("-c", "user.name=Preview", "-c", "user.email=preview@example.invalid", "-c", "commit.gpgSign=false", "commit", "-m", "chore: seed preview fixture");
const branch = [];
const addMessage = (role, content) => branch.push({ id: `preview-${branch.length + 1}`, type: "message", message: { role, content } });
addMessage("assistant", "**Teams preview · simulated workers.** Open **Agents** from the Main composer. To try a task, send `Start preview task: Show the status and round` here. No model requests or changes to your repository.");
const selection = { file: "status.test.mjs", name: "the view renders the fixture API status and round" };
const fixtureCheck = { id: "status-view", observe: "Run the named test against the offline API and view.", expected: "The view renders Ready and the round from the fixture API.", disposition: "required", selection };
const modelChoices = [
  { key: "openai/gpt-6.2-astra", label: "GPT-6.2 Astra (openai)", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { key: "openai/gpt-6.2-sol", label: "GPT-6.2 Sol (openai)", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { key: "openai/gpt-6-luna", label: "GPT-6 Luna (openai)", efforts: ["low", "medium", "high", "xhigh"] },
];
const helperModels = modelChoices.map((choice) => ({ ...choice, key: JSON.stringify(choice.key.split("/")) }));
const helpers = createHelpers({ cwd: repo, models: () => helperModels,
  openWorker: async () => { throw new Error("Sub-agents do not run in this offline preview."); },
});
const team = createAgentTeam({
  captureBlocker: () => (blocker) => {
    addMessage("assistant", blocker.verification?.status === "awaiting"
      ? "The fixture awaits verification. Type **Verify preview candidate** to run the offline fixture’s named test."
      : "The simulated team is blocked. Check Teams Context; in the live app Main would investigate or ask for direction.");
    return true;
  },
  captureHandoff: () => () => { addMessage("assistant", "The simulated team finished. **View team result** in the sidebar to inspect the combined changes. Type exactly **Discard team result** to retain this fixture workspace and start another task, or use sidebar Apply to apply only to the disposable fixture checkout."); return true; },
  modelChoices,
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
          await writeFile(join(cwd, selection.file), `import test from "node:test";
import assert from "node:assert/strict";
import { status } from "./api.js";
import { renderStatus } from "./view.js";
test(${JSON.stringify(selection.name)}, () => {
  assert.equal(status.label, "Ready");
  assert.ok(Number.isInteger(status.round) && status.round > 0);
  assert.equal(renderStatus(), \`Ready · round \${status.round}\`);
});\n`);
        }
        const report = `${role}: simulated handoff. Received ${files} text file(s) and ${images.length} image(s) this turn.`;
        const acceptanceChecks = role === "Test Lead" ? [fixtureCheck] : undefined;
        listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: JSON.stringify({ status: "done", report, acceptanceChecks }) }] } });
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
    helpers,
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
      const requirement = prompt.match(/^start preview task:\s*(\S[\s\S]*)$/i)?.[1];
      if (requirement) {
        if (!team.snapshot().canStart) addMessage("assistant", "Finish or discard the current fixture task first.");
        else team.start(requirement);
        return;
      }
      if (command === "verify preview candidate") {
        const { verification, workspace } = team.snapshot();
        if (verification?.status !== "awaiting" || !workspace) {
          addMessage("assistant", "There is no current fixture awaiting verification.");
          return;
        }
        try {
          const plan = await prepareTeamTest(fixtureCheck, workspace.cwd, { id: fixtureCheck.id, ...selection });
          const receipt = plan && await executeTeamTest(plan);
          if (!receipt) throw new Error("The fixture's planned test is missing.");
          await team.submitEvidence(verification.binding, [receipt], () => true);
        } catch (error) {
          addMessage("assistant", `Could not record fixture verification: ${error.message}`);
        }
        return;
      }
      if (command === "discard team result" && team.snapshot().phase === "done") {
        await team.finish("discard", repo, () => true);
        addMessage("assistant", "Discarded. The simulated workspace is retained. Send another `Start preview task:` request here to start a fresh task.");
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
