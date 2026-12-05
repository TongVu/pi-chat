// Offline loopback preview of helper progress and Teams response Markdown. No provider or workspace writes.
import { setTimeout as delay } from "node:timers/promises";
import { createHelpers } from "../src/helpers.ts";
import { startChatServer } from "../src/server.ts";

const model = { provider: "openai", id: "gpt-6-luna" };
const key = JSON.stringify([model.provider, model.id]);
const finding = "## Offline Scout finding\n\n- The fixture file was read.\n\n```js\nconst status = 'ready';\n```\n\n[Safe link](https://example.com) [unsafe link](javascript:alert(1)) <img src=x onerror=alert(1)>";
const agentText = "## Offline Frontend agent\n\n- This transcript is served by the authenticated Teams fixture.\n\n[Safe link](https://example.com) [unsafe link](javascript:alert(1)) <img src=x onerror=alert(1)>";
const helpers = createHelpers({
  cwd: process.cwd(),
  idleTimeoutMs: 250,
  jobTimeoutMs: 5_000,
  models: () => [{ key, label: "GPT-6 Luna (offline)", efforts: ["high"] }],
  resolveModel: (choice, effort) => choice === key && effort === "high" ? { model, effort } : undefined,
  createFileTools: async () => ({
    read: async () => ({ path: "preview/status.js", text: "export const status = 'ready';" }),
    list: async () => ({ paths: ["preview/status.js"], complete: true }),
    search: async () => ({ matches: [], complete: true }),
  }),
  openWorker: async ({ model: selected, thinkingLevel }) => ({
    model: selected.model,
    thinkingLevel,
    async run(_brief, { signal, onProgress }) {
      if (signal.aborted) throw signal.reason;
      // Four meaningful fixture progress events span the 250 ms idle interval.
      for (let i = 0; i < 4; i++) {
        await delay(150, undefined, { signal });
        onProgress?.();
      }
      return { report: finding };
    },
    abort() {},
    dispose() {},
  }),
});
const requestId = "combined-preview-turn";
helpers.arm(requestId, 0);
void helpers.dispatch([{ id: "scout", brief: "Read the offline preview status fixture." }], { requestId, branch: 0 })
  .catch((error) => console.error("Offline helper fixture failed:", error.message));

const teamRole = { id: "frontend", name: "Frontend implementer", status: "done", report: agentText, model: key, effort: "high" };
const team = {
  get pollState() { return { revision: 1, active: false }; },
  snapshot(role) {
    return {
      phase: "done", revision: 1, taskId: "combined-preview-task", taskGeneration: 1, canStart: false,
      round: 1, maxRounds: 1, brief: "Offline Teams Markdown fixture", mainChatManaged: false,
      roles: [{ ...teamRole }], settings: { frontend: { model: key, effort: "high" } },
      modelChoices: [{ key, label: "GPT-6 Luna (offline)", efforts: ["high"] }],
      messages: role === "frontend" ? [{ who: "Agent", text: agentText }, { who: "User", text: "This user row remains plain text." }] : undefined,
    };
  },
};

const server = await startChatServer({
  ttlMs: 8 * 60 * 60_000,
  closeTeamOnClose: false,
  chat: {
    helpers,
    team,
    getBranch: () => [{ id: "combined-preview", type: "message", message: { role: "assistant", content: "Offline combined preview: open Agents, then choose Scout and Frontend implementer." } }],
    isIdle: () => true,
    getSessionName: () => "Combined offline preview",
    getSessionId: () => "combined-preview",
  },
});
process.once("SIGINT", server.close);
process.once("SIGTERM", server.close);
console.log(server.url);
